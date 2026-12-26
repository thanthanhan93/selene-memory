import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { SCRIPT, tmp, mkrepo, g } from '../../testkit.mjs';
import { writeRoleEntry } from '../../entity/role-map.mjs';
import { appendAction, readActions } from '../../entity/action-ledger.mjs';
import { linkText } from '../../entity/backlog.mjs';
import { formatLedgerLines } from './ledger.mjs';

/** @param {string} [proj] */
function makeEnvSandbox(proj = 'demo-proj') {
  const root = tmp();
  const bank = join(root, 'bank');
  mkdirSync(bank, { recursive: true });
  const repo = mkrepo(proj, 'main');
  const wt = join(root, 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat-ledger');
  return { root, bank, repo, wt, proj };
}

/** @param {string} bank @param {Record<string, string>} [extra] @returns {NodeJS.ProcessEnv} */
function cleanCliEnv(bank, extra = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, MEMORY_BANK: bank };
  for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_LAUNCH', 'ORCA_AGENT_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'OPENCODE', 'OPENCODE_CLIENT', 'OPENCODE_PID', 'OPENCODE_SESSION_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'AGY']) {
    delete env[k];
  }
  return { ...env, ...extra };
}

/** @param {string[]} args @param {{ cwd: string, env: NodeJS.ProcessEnv }} opts */
const runBank = (args, { cwd, env }) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8' });

test('bank ledger add/read round-trips in time order, fails open on add, and joins PRs on read', () => {
  const { root, bank, wt, proj } = makeEnvSandbox();
  writeRoleEntry('term_rev1', 'reviewer', { bank });

  const addOk = runBank(
    ['ledger', 'add', '--action', 'commit', '--item', 'item-1', '--detail', 'abc1234 first commit'],
    { cwd: wt, env: cleanCliEnv(bank, { ORCA_TERMINAL_HANDLE: 'term_rev1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: '12345678-abcd-ef01' }) },
  );
  assert.equal(addOk.status, 0, addOk.stderr);

  const addOther = runBank(
    ['ledger', 'add', '--action', 'commit', '--item', 'item-2', '--detail', 'other session'],
    { cwd: wt, env: cleanCliEnv(bank, { ORCA_TERMINAL_HANDLE: 'term_rev1', ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'aaaa1111-2222-3333', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: '12345678-abcd-ef01' }) },
  );
  assert.equal(addOther.status, 0, addOther.stderr);

  const addNoBank = runBank(
    ['ledger', 'add', '--action', 'commit', '--detail', 'missing'],
    { cwd: wt, env: cleanCliEnv(join(root, 'no-such-bank')) },
  );
  assert.equal(addNoBank.status, 0, addNoBank.stderr);

  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\necho \'[{"number":642,"state":"OPEN","baseRefName":"main","mergedAt":null}]\'\n');
  chmodSync(join(fakeBin, 'gh'), 0o755);

  const readPr = runBank(
    ['ledger', '--item', 'item-1'],
    { cwd: wt, env: cleanCliEnv(bank, { PATH: `${fakeBin}:${process.env.PATH}` }) },
  );
  assert.equal(readPr.status, 0, readPr.stderr);
  assert.match(readPr.stdout, /claude\s+12345678\s+term_rev1\s+reviewer\s+item-1\s+commit\s+abc1234 first commit.*PR #642/);

  const readSess = runBank(
    ['ledger', '--session', 'aaaa1111'],
    { cwd: wt, env: cleanCliEnv(bank, { PATH: `${fakeBin}:${process.env.PATH}` }) },
  );
  assert.equal(readSess.status, 0, readSess.stderr);
  assert.match(readSess.stdout, /agy\s+aaaa1111\s+term_rev1\s+reviewer\s+item-2\s+commit\s+other session/);
  assert.doesNotMatch(readSess.stdout, /item-1/);

  writeFileSync(join(fakeBin, 'gh'), '#!/bin/sh\nexit 1\n');
  const readNoPr = runBank(
    ['ledger', '--item', 'item-1'],
    { cwd: wt, env: cleanCliEnv(bank, { PATH: `${fakeBin}:${process.env.PATH}` }) },
  );
  assert.equal(readNoPr.status, 0, readNoPr.stderr);
  assert.match(readNoPr.stdout, /abc1234 first commit/);
  assert.doesNotMatch(readNoPr.stdout, /PR #642/);

  const stored = readActions({ project: proj, bank });
  assert.equal(stored.length, 2);
  assert.equal(stored[0].detail, 'abc1234 first commit');
});

test('capture points: backlog mutating verbs write rows, comment/todo/role-register write none', () => {
  const { bank, wt, proj } = makeEnvSandbox();
  writeRoleEntry('term_lead1', 'lead', { bank });
  const env = cleanCliEnv(bank, { ORCA_TERMINAL_HANDLE: 'term_lead1', CLAUDECODE: '1' });

  assert.equal(runBank(['backlog', 'add', 'Demo item', '--kind', 'feat', '--id', 'demo-item', '--intent', 'works'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'assign', 'demo-item', 'agent-1'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'status', 'demo-item', 'running'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'claim', 'demo-item'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'comment', 'demo-item', 'a comment'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'todo', 'demo-item', '--add', 'step 1'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'done', 'demo-item', '--evidence', 'ok'], { cwd: wt, env }).status, 0);

  assert.equal(runBank(['backlog', 'add', 'Drop me', '--kind', 'chore', '--id', 'drop-me', '--intent', 'drop'], { cwd: wt, env }).status, 0);
  assert.equal(runBank(['backlog', 'drop', 'drop-me'], { cwd: wt, env }).status, 0);

  assert.equal(runBank(['role-register', '--terminal', 'term_worker1', '--role', 'implementer'], { cwd: wt, env }).status, 0);

  const all = readActions({ project: proj, bank });
  assert.deepEqual(
    all.map(e => [e.action, e.item]),
    [
      ['backlog:add', 'demo-item'],
      ['backlog:assign', 'demo-item'],
      ['backlog:status', 'demo-item'],
      ['backlog:claim', 'demo-item'],
      ['backlog:done', 'demo-item'],
      ['backlog:add', 'drop-me'],
      ['backlog:drop', 'drop-me'],
    ],
  );

  const itemRead = runBank(['ledger', '--item', 'demo-item'], { cwd: wt, env });
  assert.equal(itemRead.status, 0, itemRead.stderr);
  assert.equal(itemRead.stdout.trim().split('\n').length, 5);
});

test('ledger filters: --item, --since, --actor, --session, --project', () => {
  const { bank, repo, wt, proj } = makeEnvSandbox();
  const other = mkrepo('other-proj', 'main');
  const env = cleanCliEnv(bank);
  appendAction({ project: proj, action: 'backlog:add', item: 'a', actor: 'term_a', session: 'sess-aaaa', role: 'lead', detail: 'first' }, { bank, cwd: repo, env, now: new Date(2026, 0, 15, 12, 0, 0) });
  appendAction({ project: proj, action: 'backlog:done', item: 'b', actor: 'term_b', session: 'sess-bbbb', role: 'implementer', detail: 'second' }, { bank, cwd: repo, env, now: new Date(2026, 1, 10, 12, 0, 0) });
  appendAction({ project: 'other-proj', action: 'backlog:add', item: 'c', actor: 'term_c', session: 'sess-cccc', role: 'lead', detail: 'third' }, { bank, cwd: other, env, now: new Date(2026, 1, 12, 12, 0, 0) });

  const byItem = runBank(['ledger', '--item', 'a'], { cwd: repo, env });
  assert.equal(byItem.status, 0, byItem.stderr);
  assert.match(byItem.stdout, /\bterm_a\b.*\ba\b.*backlog:add\s+first/);
  assert.doesNotMatch(byItem.stdout, /second|third/);

  const byActor = runBank(['ledger', '--actor', 'term_b'], { cwd: repo, env });
  assert.equal(byActor.status, 0, byActor.stderr);
  assert.match(byActor.stdout, /second/);
  assert.doesNotMatch(byActor.stdout, /first|third/);

  const bySession = runBank(['ledger', '--project', 'other-proj', '--session', 'sess-cccc'], { cwd: repo, env });
  assert.equal(bySession.status, 0, bySession.stderr);
  assert.match(bySession.stdout, /third/);
  assert.doesNotMatch(bySession.stdout, /first|second/);

  const since = runBank(['ledger', '--since', '2026-02-01'], { cwd: repo, env });
  assert.equal(since.status, 0, since.stderr);
  assert.match(since.stdout, /second/);
  assert.doesNotMatch(since.stdout, /first/);
  assert.doesNotMatch(since.stdout, /third/);

  const byProj = runBank(['ledger', '--project', 'other-proj'], { cwd: repo, env });
  assert.equal(byProj.status, 0, byProj.stderr);
  assert.match(byProj.stdout, /third/);
  assert.doesNotMatch(byProj.stdout, /first|second/);

  const empty = runBank(['ledger', '--item', 'missing'], { cwd: repo, env });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), 'no ledger events');

  void wt;
});

test('ledger add resolves role from role-map, cli and session from env, and item from the branch claim', () => {
  const { bank, wt, proj } = makeEnvSandbox();
  const bd = join(bank, 'work', proj, 'backlog');
  mkdirSync(bd, { recursive: true });
  writeFileSync(join(bd, 'claim-item.md'), '# Claim item\n');
  writeFileSync(join(bd, 'claim-item.claim'), linkText('feat-ledger', wt));
  writeRoleEntry('term_impl9', 'implementer', { bank });

  const r = runBank(['ledger', 'add', '--action', 'backlog:status', '--detail', 'ready -> running'], {
    cwd: wt,
    env: cleanCliEnv(bank, { ORCA_TERMINAL_HANDLE: 'term_impl9', OPENCODE: '1', OPENCODE_SESSION_ID: 'ses_oc_9999' }),
  });
  assert.equal(r.status, 0, r.stderr);
  const rows = readActions({ project: proj, bank });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cli, 'opencode');
  assert.equal(rows[0].session, 'ses_oc_9999');
  assert.equal(rows[0].actor, 'term_impl9');
  assert.equal(rows[0].role, 'implementer');
  assert.equal(rows[0].item, 'claim-item');
  assert.equal(rows[0].action, 'backlog:status');
  assert.equal(rows[0].detail, 'ready -> running');
});

test('ledger errors: invalid flags and since exit 2, missing bank exits 2, add bad flags exit 2', () => {
  const { root, bank, repo, wt } = makeEnvSandbox();
  const env = cleanCliEnv(bank);

  const badFlag = runBank(['ledger', '--bogus', 'x'], { cwd: repo, env });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /unknown option --bogus/);
  assert.match(badFlag.stderr, /usage: bank ledger/);
  assert.match(badFlag.stderr, /bank ledger --help/);

  const missingValue = runBank(['ledger', '--item'], { cwd: repo, env });
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /--item needs a value/);

  const badSince = runBank(['ledger', '--since', 'not-a-date'], { cwd: repo, env });
  assert.equal(badSince.status, 2);
  assert.match(badSince.stderr, /invalid --since/);

  const missingBank = runBank(['ledger'], { cwd: repo, env: cleanCliEnv(join(root, 'nobank')) });
  assert.equal(missingBank.status, 2);
  assert.match(missingBank.stderr, /^bank: no bank at /);

  const noProject = runBank(['ledger'], { cwd: tmp(), env });
  assert.equal(noProject.status, 2);
  assert.match(noProject.stderr, /ledger needs a project/);

  const addBad = runBank(['ledger', 'add', '--bogus', 'x'], { cwd: wt, env });
  assert.equal(addBad.status, 2);
  assert.match(addBad.stderr, /unknown option --bogus/);
  assert.match(addBad.stderr, /bank ledger --help/);
  const addNoAction = runBank(['ledger', 'add', '--item', 'x'], { cwd: wt, env });
  assert.equal(addNoAction.status, 2);
  assert.match(addNoAction.stderr, /missing --action/);
  assert.match(addNoAction.stderr, /bank ledger --help/);
  assert.equal(existsSync(join(bank, 'work')), false);
});

test('formatLedgerLines prints no-event line, fixed columns and a commit PR join only on commit rows', () => {
  assert.deepEqual(formatLedgerLines([]), ['no ledger events']);
  const rows = [
    { t: '2026-11-02T10:00:00.000Z', cli: 'claude', session: '12345678-aaaa', actor: 'term_1', role: 'implementer', item: 'item-1', action: 'commit', detail: 'abc1234 msg', branch: 'feat-x' },
    { t: '2026-11-02T10:01:00.000Z', cli: 'opencode', session: '', actor: '?', role: '?', item: '', action: 'backlog:add', detail: 'feat: x' },
  ];
  let lookups = 0;
  const lines = formatLedgerLines(rows, {
    cwd: '/repo',
    lookupPrs: (_cwd, branch) => {
      lookups++;
      assert.equal(branch, 'feat-x');
      return { ok: true, prs: [{ number: 9 }, { number: 7 }, { number: 9 }] };
    },
  });
  assert.equal(lookups, 1);
  assert.match(lines[0], /^2026-11-02T10:00:00\.000Z\s+claude\s+12345678\s+term_1\s+implementer\s+item-1\s+commit\s+abc1234 msg \(PR #7, #9\)$/);
  assert.match(lines[1], /^2026-11-02T10:01:00\.000Z\s+opencode\s+-\s+\?\s+\?\s+-\s+backlog:add\s+feat: x$/);
});

test('ledger filters: --action, --role, and --item <KEY>', () => {
  const { bank, repo, proj } = makeEnvSandbox();
  const bd = join(bank, 'work', proj, 'backlog');
  mkdirSync(bd, { recursive: true });
  writeFileSync(join(bd, 'sm-23-fix-ledger.md'), '---\nkey: SM-23\nkind: fix\nstatus: ready\n---\n# Fix ledger\n');
  const env = cleanCliEnv(bank);
  appendAction({ project: proj, action: 'backlog:add', item: 'sm-23-fix-ledger', role: 'lead', detail: 'added' }, { bank, cwd: repo, env });
  appendAction({ project: proj, action: 'review', item: 'sm-23-fix-ledger', role: 'reviewer', detail: 'reviewed' }, { bank, cwd: repo, env });
  appendAction({ project: proj, action: 'backlog:drop', item: 'sm-99-gone', role: 'lead', detail: 'dropped' }, { bank, cwd: repo, env });

  const byAction = runBank(['ledger', '--action', 'review'], { cwd: repo, env });
  assert.equal(byAction.status, 0, byAction.stderr);
  assert.match(byAction.stdout, /reviewed/);
  assert.doesNotMatch(byAction.stdout, /added|dropped/);

  const byRole = runBank(['ledger', '--role', 'reviewer'], { cwd: repo, env });
  assert.equal(byRole.status, 0, byRole.stderr);
  assert.match(byRole.stdout, /reviewed/);
  assert.doesNotMatch(byRole.stdout, /added|dropped/);

  const byKey = runBank(['ledger', '--item', 'SM-23'], { cwd: repo, env });
  assert.equal(byKey.status, 0, byKey.stderr);
  assert.match(byKey.stdout, /added/);
  assert.match(byKey.stdout, /reviewed/);
  assert.doesNotMatch(byKey.stdout, /dropped/);

  const byDroppedKey = runBank(['ledger', '--item', 'sm-99'], { cwd: repo, env });
  assert.equal(byDroppedKey.status, 0, byDroppedKey.stderr);
  assert.match(byDroppedKey.stdout, /dropped/);
  assert.doesNotMatch(byDroppedKey.stdout, /added|reviewed/);
});

test('ledger add --item <KEY> stores the full item id; an unknown key is stored as given', () => {
  const { bank, repo, proj } = makeEnvSandbox();
  const bd = join(bank, 'work', proj, 'backlog');
  mkdirSync(bd, { recursive: true });
  writeFileSync(join(bd, 'sm-23-fix-ledger.md'), '---\nkey: SM-23\nkind: fix\nstatus: ready\n---\n# Fix ledger\n');
  const env = cleanCliEnv(bank);

  const addKey = runBank(['ledger', 'add', '--action', 'review', '--item', 'SM-23', '--detail', 'by key'], { cwd: repo, env });
  assert.equal(addKey.status, 0, addKey.stderr);
  const rows = readActions({ project: proj, bank });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item, 'sm-23-fix-ledger');

  for (const item of ['SM-23', 'sm-23-fix-ledger']) {
    const read = runBank(['ledger', '--item', item], { cwd: repo, env });
    assert.equal(read.status, 0, read.stderr);
    assert.match(read.stdout, /by key/, item);
  }

  const addUnknown = runBank(['ledger', 'add', '--action', 'note', '--item', 'NO-SUCH-99', '--detail', 'unknown kept'], { cwd: repo, env });
  assert.equal(addUnknown.status, 0, addUnknown.stderr);
  const all = readActions({ project: proj, bank });
  assert.equal(all.length, 2);
  assert.equal(all.find(r => r.detail === 'unknown kept')?.item, 'NO-SUCH-99');
});

test('ledger add still records the item as given when item lookup fails', () => {
  const { bank, repo, proj } = makeEnvSandbox();
  const wd = join(bank, 'work', proj);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, 'backlog'), 'not a directory\n');
  const r = runBank(['ledger', 'add', '--action', 'note', '--item', 'SM-23', '--detail', 'lookup failed'], { cwd: repo, env: cleanCliEnv(bank) });
  assert.equal(r.status, 0, r.stderr);
  const rows = readActions({ project: proj, bank });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item, 'SM-23');
  assert.equal(rows[0].detail, 'lookup failed');
});

test('ledger add exits 2 outside a repo or on bad project name, and exits 0 silently on missing bank', () => {
  const { root, bank } = makeEnvSandbox();
  const outside = tmp();
  const env = cleanCliEnv(bank);

  const noRepo = runBank(['ledger', 'add', '--action', 'note', '--detail', 'outside'], { cwd: outside, env });
  assert.equal(noRepo.status, 2);
  assert.match(noRepo.stderr, /project|git repo/i);
  assert.match(noRepo.stderr, /bank ledger --help/);

  const badProj = runBank(['ledger', 'add', '--action', 'note', '--project', '../bad', '--detail', 'bad'], { cwd: outside, env });
  assert.equal(badProj.status, 2);
  assert.match(badProj.stderr, /invalid project name/i);
  assert.match(badProj.stderr, /bank ledger --help/);

  const missingBank = runBank(['ledger', 'add', '--action', 'note', '--detail', 'nobank'], { cwd: outside, env: cleanCliEnv(join(root, 'missing-bank')) });
  assert.equal(missingBank.status, 0);
  assert.equal(missingBank.stdout, '');
  assert.equal(missingBank.stderr, '');
});
