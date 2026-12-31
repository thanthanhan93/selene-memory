import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp, mkbank, mkrepo, run } from '../../testkit.ts';
import { runBank } from '../../testkit/cli.ts';
import { ROLES, readRoleEntry, roleMode } from '../../entity/role-map.ts';

test('role-register: registers every valid role and overwrites existing handle', () => {
  const bank = mkbank(), repo = mkrepo('rr');
  for (const role of ROLES) {
    const h = `term_${role}_1`;
    const r = run(bank, repo, 'role-register', '--terminal', h, '--role', role);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^registered ${h} as ${role} \\((main|worker)\\)\\n$`));
    const entry = readRoleEntry(h, bank);
    assert.ok(entry);
    assert.equal(entry.role, role);
    assert.equal(entry.mode, roleMode(role));
  }
  const up = run(bank, repo, 'role-register', '--terminal', 'term_reviewer_1', '--role', 'lead');
  assert.equal(up.status, 0);
  const updated = readRoleEntry('term_reviewer_1', bank);
  assert.ok(updated);
  assert.equal(updated.role, 'lead');
});

test('role-register: accepts --item without writing a duplicate dispatch ledger entry', () => {
  const bank = mkbank(), repo = mkrepo('rr-item');
  const r = run(bank, repo, 'role-register', '--terminal', 'term_impl_2', '--role', 'implementer', '--item', 'my-item');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^registered term_impl_2 as implementer \(worker\)\n$/);
  const led = run(bank, repo, 'ledger', '--item', 'my-item');
  assert.equal(led.status, 0, led.stderr);
  assert.equal(led.stdout.trim(), 'no ledger events');
  assert.equal(readRoleEntry('term_impl_2', bank)?.item, 'my-item');
});

test('role-register: rejects bad arguments and missing bank with exit 2', async () => {
  const bank = mkbank(), repo = mkrepo('rr-bad');
  for (const args of [
    ['role-register'],
    ['role-register', '--terminal', 'term_1'],
    ['role-register', '--role', 'lead'],
    ['role-register', '--terminal', '../bad', '--role', 'lead'],
    ['role-register', '--terminal', 'term_1', '--role', 'bogus'],
    ['role-register', '--terminal', 'term_1', '--role', 'lead', '--item'],
    ['role-register', '--terminal', 'term_1', '--role', 'lead', '--item', ''],
    ['role-register', '--terminal', 'term_1', '--role', 'lead', '--item', 'BAD_ID'],
    ['role-register', '--terminal', 'term_1', '--role', 'lead', '--item', '-bad'],
    ['role-register', '--terminal', 'term_1', '--role', 'lead', '--extra'],
  ]) {
    const r = run(bank, repo, ...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^usage: bank role-register --terminal <handle> --role </);
  }
  const missing = join(tmp(), 'nobank');
  const nb = await runBank(['role-register', '--terminal', 'term_1', '--role', 'lead'], { env: { ...process.env, HOME: tmp('rr-home-'), MEMORY_BANK: missing }, cwd: repo });
  assert.equal(nb.status, 2);
  assert.match(nb.stderr, /^bank: no bank at /);
});
