import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkrepo, put, tmp } from '../../bin/testkit.mjs';
import { writeRoleEntry } from '../../bin/entity/role-map.mjs';
import { BASE, ROOT_DIR, claudeBin, run, seedPinnedPstack } from '../../bin/feature/setup/setup-helpers.mjs';
import { fx, ev, withEnv, pollUntil, loadPlugin, contextText } from './harness.mjs';
import { ledgerSandbox, readLedger } from '../test-helpers.mjs';

// adapters/opencode/fixtures/session.context.json is not a CLI-dumped event: its shape follows the opencode 2.6.7 session.context reply with synthetic text.

const fakeBin = (workers = []) => {
  const dir = tmp('oc-bin-');
  writeFileSync(join(dir, 'orca'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ ok: true, result: { workers } })}\nEOF\n`);
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'orca'), 0o755);
  chmodSync(join(dir, 'gh'), 0o755);
  return dir;
};

const opencodeBinary = () => {
  const dir = tmp('oc-opencode-bin-');
  const bin = join(dir, 'opencode');
  writeFileSync(bin, '#!/bin/sh\necho "Unexpected positional arguments" >&2\nexit 1\n');
  chmodSync(bin, 0o755);
  return bin;
};

const withExecPath = async (value, fn) => {
  const prev = process.execPath;
  process.execPath = value;
  try { return await fn(); } finally { process.execPath = prev; }
};

const groupBank = (repo, prefix) => {
  const bank = join(tmp(prefix), 'bank');
  put(bank, 'me.md', '## Replies\n- REPLIES_WORD\n\n## Decisions\n- DECISIONS_WORD\n\n## Before acting\n- BEFORE_ACTING_WORD\n');
  put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
  put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_WORD\n');
  put(bank, 'groups/cds/inbox.jsonl', JSON.stringify({ at: '2026-12-23T00:00:00.000Z', text: 'INBOX_WORD' }) + '\n');
  return bank;
};

test('top-level Stop: a reviewer session records one review with meta.via session', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('oc-stop-');
  writeRoleEntry('term_rev_oc', 'reviewer', { bank });
  await withEnv({ ...env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: 'term_rev_oc' }, async () => {
    const sid = 'ses_demo_oc_stop';
    const p = await loadPlugin({
      directory: wt,
      get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
    });
    p.emit(ev('session.execution.succeeded', sid));
    const rows = await pollUntil(() => {
      const reviews = readLedger(bank, proj).filter(r => r.action === 'review');
      return reviews.length ? reviews : null;
    });
    assert.ok(rows, 'expected one review row');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cli, 'opencode');
    assert.equal(rows[0].session, sid);
    assert.equal(rows[0].role, 'reviewer');
    assert.equal(rows[0].meta.via, 'session');
    assert.equal(rows[0].meta.child_session, null);
    assert.equal(rows[0].meta.dispatch_id, null);
    assert.equal(rows[0].meta.verdict, 'APPROVE');
    assert.equal(rows[0].meta.range, '1111111..2222222');
    assert.equal(readLedger(bank, proj).filter(r => r.action === 'unit:done').length, 0);
    await p.dispose();
  });
});

test('role: a structured worker session gets the compact set, an owner session gets the full set', async () => {
  const repo = mkrepo('oc-role');
  const bank = groupBank(repo, 'oc-role-');
  const bin = fakeBin([{ agentTerminalHandle: 'structworker_abc', dispatchStatus: 'dispatched', resource: { endpointIncarnation: 'structured:abc-123' } }]);
  const baseEnv = { ...process.env, HOME: join(tmp('oc-role-home-'), 'home'), MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_LAUNCH: '', ORCA_AGENT_SESSION_ID: '', ORCA_STRUCTURED_SESSION: '', BANK_DISPATCH: '' };

  await withEnv({ ...baseEnv, ORCA_STRUCTURED_SESSION: '1', ORCA_AGENT_SESSION_ID: 'abc-123' }, async () => {
    const p = await loadPlugin({ directory: repo });
    const out = await contextText(p, 'ses_demo_structured_worker');
    assert.match(out, /# How I work \(me\.md\)/);
    assert.match(out, /BEFORE_ACTING_WORD/);
    assert.match(out, /# Group cds guide/);
    assert.match(out, /GUIDE_WORD/);
    assert.doesNotMatch(out, /REPLIES_WORD|DECISIONS_WORD|# Group memory protocol|Said today|INBOX_WORD/);
    await p.dispose();
  });

  await withEnv(baseEnv, async () => {
    const p = await loadPlugin({ directory: repo });
    const out = await contextText(p, 'ses_demo_owner');
    assert.match(out, /REPLIES_WORD/);
    assert.match(out, /DECISIONS_WORD/);
    assert.match(out, /# Group memory protocol/);
    assert.match(out, /# Group cds guide/);
    assert.match(out, /GUIDE_WORD/);
    assert.match(out, /Said today/);
    assert.match(out, /INBOX_WORD/);
    await p.dispose();
  });
});

test('opencode start: setup installs the plugin and a session opened through that link gets its full context', async () => {
  const repo = mkrepo('oc-start');
  const bank = groupBank(repo, 'oc-start-');
  const home = join(tmp('oc-start-home-'), 'home');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  seedPinnedPstack(home);
  const env = { PATH: `${claudeBin()}:${BASE}`, HOME: home, MEMORY_BANK: bank };
  const r = run(env, 'setup');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const link = join(home, '.config', 'opencode', 'plugins', 'memory-bank.js');
  assert.equal(realpathSync(link), realpathSync(join(ROOT_DIR, 'adapters', 'opencode', 'bank.js')));
  await withEnv(env, async () => {
    const p = await loadPlugin({ directory: repo, url: pathToFileURL(link).href });
    const out = await contextText(p, 'ses_demo_opened_right_after_setup');
    assert.match(out, /# How I work \(me\.md\)/);
    assert.match(out, /BEFORE_ACTING_WORD/);
    assert.match(out, /REPLIES_WORD/);
    assert.match(out, /DECISIONS_WORD/);
    assert.match(out, /# Group memory protocol/);
    assert.match(out, /# Group cds guide/);
    assert.match(out, /GUIDE_WORD/);
    assert.match(out, /Said today/);
    assert.match(out, /INBOX_WORD/);
    await p.dispose();
  });
});

test('context: plugin calls bank with node when opencode runs it with its own execPath', async () => {
  const repo = mkrepo('oc-execpath-ctx');
  const bank = groupBank(repo, 'oc-execpath-ctx-');
  const bin = fakeBin();
  const env = { ...process.env, HOME: join(tmp('oc-execpath-ctx-home-'), 'home'), MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: '', ORCA_AGENT_LAUNCH: '', ORCA_AGENT_SESSION_ID: '', ORCA_STRUCTURED_SESSION: '', BANK_DISPATCH: '' };
  await withEnv(env, async () => {
    const p = await loadPlugin({ directory: repo });
    const out = await withExecPath(opencodeBinary(), () => contextText(p, 'ses_demo_oc_execpath_context'));
    assert.match(out, /# How I work \(me\.md\)/);
    assert.match(out, /REPLIES_WORD/);
    await p.dispose();
  });
});

test('Stop: plugin records a review with node when opencode runs it with its own execPath', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('oc-execpath-stop-');
  writeRoleEntry('term_rev_oc_execpath', 'reviewer', { bank });
  await withEnv({ ...env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: 'term_rev_oc_execpath', BANK_TEST_WAIT_MS: '3000' }, async () => {
    const sid = 'ses_demo_oc_execpath_stop';
    const p = await loadPlugin({
      directory: wt,
      get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
    });
    await withExecPath(opencodeBinary(), async () => {
      p.emit(ev('session.execution.succeeded', sid));
      const rows = await pollUntil(() => {
        const reviews = readLedger(bank, proj).filter(r => r.action === 'review');
        return reviews.length ? reviews : null;
      });
      assert.ok(rows, 'expected one review row');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].cli, 'opencode');
      assert.equal(rows[0].session, sid);
      assert.equal(rows[0].role, 'reviewer');
    });
    await p.dispose();
  });
});
