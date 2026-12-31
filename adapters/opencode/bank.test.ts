import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkrepo, put, tmp } from '../../bin/testkit.ts';
import { readRoleEntry, writeRoleEntry } from '../../bin/entity/role-map.ts';
import { BASE, ROOT_DIR, claudeBin, run, seedPinnedPstack } from '../../bin/feature/setup/setup-helpers.ts';
import { fx, ev, withEnv, pollUntil, loadPlugin, contextText } from './harness.ts';
import { ledgerSandbox, readLedger } from '../test-helpers.ts';

// adapters/opencode/fixtures/session.context.json is not a CLI-dumped event: its shape follows the opencode 2.6.7 session.context reply with synthetic text. The prompt hook event in this file is also constructed, following the opencode session prompt hook shape ({ sessionID, prompt: { text } }).

const fakeBin = (workers: unknown[] = []) => {
  const dir = tmp('oc-bin-');
  writeFileSync(join(dir, 'orca'), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ ok: true, result: { workers } })}\nEOF\n`);
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'orca'), 0o755);
  chmodSync(join(dir, 'gh'), 0o755);
  return dir;
};

const watchingBin = () => {
  const bin = fakeBin();
  writeFileSync(join(bin, 'node'), `#!/bin/sh
[ -n "$OC_TEST_NODE_LOG" ] && printf '%s\\n' "$2 $3 $4 $5 $6 $7" >> "$OC_TEST_NODE_LOG"
if [ "$2" = "context" ] && [ -n "$OC_TEST_FAIL_SUB" ] && [ "$3" = "$OC_TEST_FAIL_SUB" ]; then exit 1; fi
exec "${process.execPath}" "$@"
`);
  chmodSync(join(bin, 'node'), 0o755);
  return bin;
};

const contextLoadCalls = (log: string) => readFileSync(log, 'utf8').trim().split('\n').filter(s => /^context (?!role(?: |$))/.test(s));

const opencodeBinary = () => {
  const dir = tmp('oc-opencode-bin-');
  const bin = join(dir, 'opencode');
  writeFileSync(bin, '#!/bin/sh\necho "Unexpected positional arguments" >&2\nexit 1\n');
  chmodSync(bin, 0o755);
  return bin;
};

const withExecPath = async <T>(value: string, fn: () => Promise<T> | T): Promise<T> => {
  const prev = process.execPath;
  process.execPath = value;
  try { return await fn(); } finally { process.execPath = prev; }
};

const groupBank = (repo: string, prefix: string) => {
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
    assert.equal(rows[0].meta?.via, 'session');
    assert.equal(rows[0].meta?.child_session, null);
    assert.equal(rows[0].meta?.dispatch_id, null);
    assert.equal(rows[0].meta?.verdict, 'APPROVE');
    assert.equal(rows[0].meta?.range, '1111111..2222222');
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

const plainEnv = (prefix: string, bank: string, bin: string, log: string) => ({
  HOME: join(tmp(`${prefix}home-`), 'home'),
  MEMORY_BANK: bank,
  PATH: `${bin}:${process.env.PATH}`,
  ORCA_TERMINAL_HANDLE: '',
  ORCA_AGENT_LAUNCH: '',
  ORCA_AGENT_SESSION_ID: '',
  ORCA_STRUCTURED_SESSION: '',
  BANK_DISPATCH: '',
  OC_TEST_NODE_LOG: log,
});

test('context: a load that times out reloads on the next turn', async () => {
  const repo = mkrepo('oc-timeout');
  const bank = groupBank(repo, 'oc-timeout-');
  const bin = watchingBin();
  const log = join(tmp('oc-timeout-log-'), 'calls.log');
  await withEnv(plainEnv('oc-timeout-', bank, bin, log), async () => {
    const p = await loadPlugin({ directory: repo });
    const sid = 'ses_demo_timeout_retry';
    const first = await withEnv({ BANK_ADAPTER_TIMEOUT_MS: '1' }, () => contextText(p, sid));
    assert.equal(first, '');
    const second = await contextText(p, sid);
    assert.match(second, /BEFORE_ACTING_WORD/);
    assert.match(second, /GUIDE_WORD/);
    await p.dispose();
  });
});

test('context: some failed commands still return the working parts this turn and reload on the next', async () => {
  const repo = mkrepo('oc-partial');
  const bank = groupBank(repo, 'oc-partial-');
  const bin = watchingBin();
  const log = join(tmp('oc-partial-log-'), 'calls.log');
  await withEnv(plainEnv('oc-partial-', bank, bin, log), async () => {
    const p = await loadPlugin({ directory: repo });
    const sid = 'ses_demo_partial_failure';
    const first = await withEnv({ OC_TEST_FAIL_SUB: 'protocol' }, () => contextText(p, sid));
    assert.match(first, /BEFORE_ACTING_WORD/);
    assert.match(first, /INBOX_WORD/);
    assert.doesNotMatch(first, /GUIDE_WORD/);
    assert.equal(contextLoadCalls(log).length, 4);
    const second = await contextText(p, sid);
    assert.match(second, /BEFORE_ACTING_WORD/);
    assert.match(second, /GUIDE_WORD/);
    assert.equal(contextLoadCalls(log).length, 8);
    await p.dispose();
  });
});

test('context: a healthy session keeps its text and loads once over three turns', async () => {
  const repo = mkrepo('oc-empty-ok');
  const bank = groupBank(repo, 'oc-empty-ok-');
  const bin = watchingBin();
  const log = join(tmp('oc-empty-ok-log-'), 'calls.log');
  await withEnv(plainEnv('oc-empty-ok-', bank, bin, log), async () => {
    const p = await loadPlugin({ directory: repo });
    const sid = 'ses_demo_empty_success';
    const first = await contextText(p, sid);
    assert.match(first, /BEFORE_ACTING_WORD/);
    assert.equal(contextLoadCalls(log).length, 4);
    const second = await contextText(p, sid);
    const third = await contextText(p, sid);
    assert.equal(second, first);
    assert.equal(third, first);
    assert.equal(contextLoadCalls(log).length, 4);
    await p.dispose();
  });
});

test('worker: a failed compact load retries next turn and an empty successful compact load is kept', async () => {
  const repo = mkrepo('oc-worker');
  const bank = groupBank(repo, 'oc-worker-');
  const handle = 'term_oc_worker_retry';
  writeRoleEntry(handle, 'implementer', { bank });
  const bin = watchingBin();
  const log = join(tmp('oc-worker-log-'), 'calls.log');
  const compactCalls = (target: string) => contextLoadCalls(target).filter(s => s.startsWith('context subagent'));
  await withEnv({ ...plainEnv('oc-worker-', bank, bin, log), ORCA_TERMINAL_HANDLE: handle }, async () => {
    const p = await loadPlugin({ directory: repo });
    const sid = 'ses_demo_worker_retry';
    const first = await withEnv({ OC_TEST_FAIL_SUB: 'subagent' }, () => contextText(p, sid));
    assert.doesNotMatch(first, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.equal(compactCalls(log).length, 1);
    const second = await contextText(p, sid);
    assert.match(second, /BEFORE_ACTING_WORD/);
    assert.match(second, /GUIDE_WORD/);
    assert.equal(compactCalls(log).length, 2);
    const third = await contextText(p, sid);
    assert.equal(third, second);
    assert.equal(compactCalls(log).length, 2);
    await p.dispose();
  });

  const emptyBank = join(tmp('oc-worker-empty-bank-'), 'bank');
  mkdirSync(emptyBank, { recursive: true });
  const emptyHandle = 'term_oc_worker_empty';
  writeRoleEntry(emptyHandle, 'implementer', { bank: emptyBank });
  const emptyLog = join(tmp('oc-worker-empty-log-'), 'calls.log');
  await withEnv({ ...plainEnv('oc-worker-empty-', emptyBank, bin, emptyLog), ORCA_TERMINAL_HANDLE: emptyHandle }, async () => {
    const p = await loadPlugin({ directory: repo });
    const sid = 'ses_demo_worker_empty';
    const first = await contextText(p, sid);
    const second = await contextText(p, sid);
    const third = await contextText(p, sid);
    assert.doesNotMatch(first, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.doesNotMatch(second, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.doesNotMatch(third, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.equal(compactCalls(emptyLog).length, 1);
    await p.dispose();
  });
});

test('subagent: a failed compact load retries next turn and an empty successful compact load is kept', async () => {
  const repo = mkrepo('oc-subagent');
  const bank = groupBank(repo, 'oc-subagent-');
  const bin = watchingBin();
  const log = join(tmp('oc-subagent-log-'), 'calls.log');
  const get = async () => ({ ...fx('session.get'), location: { directory: repo }, parentID: 'ses_parent_demo', agent: 'explore' });
  const compactCalls = (target: string) => contextLoadCalls(target).filter(s => s.startsWith('context subagent'));
  await withEnv(plainEnv('oc-subagent-', bank, bin, log), async () => {
    const p = await loadPlugin({ directory: repo, get });
    const sid = 'ses_demo_subagent_retry';
    const first = await withEnv({ OC_TEST_FAIL_SUB: 'subagent' }, () => contextText(p, sid));
    assert.doesNotMatch(first, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.equal(compactCalls(log).length, 1);
    const second = await contextText(p, sid);
    assert.match(second, /BEFORE_ACTING_WORD/);
    assert.match(second, /GUIDE_WORD/);
    assert.equal(compactCalls(log).length, 2);
    const third = await contextText(p, sid);
    assert.equal(third, second);
    assert.equal(compactCalls(log).length, 2);
    await p.dispose();
  });

  const emptyBank = join(tmp('oc-subagent-empty-bank-'), 'bank');
  mkdirSync(emptyBank, { recursive: true });
  const emptyLog = join(tmp('oc-subagent-empty-log-'), 'calls.log');
  await withEnv({ ...plainEnv('oc-subagent-empty-', emptyBank, bin, emptyLog) }, async () => {
    const p = await loadPlugin({ directory: repo, get });
    const sid = 'ses_demo_subagent_empty';
    const first = await contextText(p, sid);
    const second = await contextText(p, sid);
    const third = await contextText(p, sid);
    assert.doesNotMatch(first, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.doesNotMatch(second, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.doesNotMatch(third, /BEFORE_ACTING_WORD|GUIDE_WORD/);
    assert.equal(compactCalls(emptyLog).length, 1);
    await p.dispose();
  });
});

test('prompt hook: a /lead kickoff records one lead row with cli, actor, session, item and role-map entry', async () => {
  const { bank, wt, proj, env } = ledgerSandbox('oc-lead-');
  const handle = 'term_oc_lead_1';
  const sid = 'ses_oc_lead_1';
  const kickoff = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  await withEnv({ ...env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: handle, BANK_DISPATCH: '' }, async () => {
    const p = await loadPlugin({
      directory: wt,
      get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
    });
    const event = () => ({ sessionID: sid, prompt: { text: kickoff } });
    await p.hooks.prompt(event());
    await p.hooks.prompt(event());
    const leads = readLedger(bank, proj).filter(r => r.action === 'lead');
    assert.equal(leads.length, 1);
    assert.equal(leads[0].cli, 'opencode');
    assert.equal(leads[0].actor, handle);
    assert.equal(leads[0].session, sid);
    assert.equal(leads[0].role, 'lead');
    assert.equal(leads[0].item, 'feat-ledger');
    assert.equal(leads[0].detail, 'via=prompt');
    assert.deepEqual(leads[0].meta, { via: 'prompt' });
    assert.equal(readRoleEntry(handle, bank)?.role, 'lead');
    assert.equal(readRoleEntry(handle, bank)?.item, 'feat-ledger');
    await p.dispose();
  });
});

test('bot worker-start in script, loop and background forms plus /lead prompt records exactly one lead row', async () => {
  const kickoff = 'Read ~/.config/luna-bank/framework/prompts/commands/lead/SKILL.md and act as that role.\n/lead feat-ledger cheap';
  for (const form of ['script', 'loop', 'background']) {
    const { root, bank, wt, proj, env } = ledgerSandbox(`oc-lead-${form}-`);
    const handle = `term_oc_lead_${form}`;
    const botSid = `ses_oc_bot_${form}`;
    const leadSid = `ses_oc_lead_${form}`;
    const workerStart = `orca orchestration worker-start --agent claude --worktree path:${wt} --spec ${JSON.stringify(kickoff)} --terminal ${handle} --json`;
    const scriptFile = join(root, 'start-lead.sh');
    writeFileSync(scriptFile, `#!/bin/sh\n${workerStart}\n`);
    const command = form === 'script' ? `sh ${scriptFile}` : form === 'loop' ? `for i in 1; do ${workerStart}; done` : `${workerStart} &`;
    await withEnv({ ...env, MEMORY_BANK: bank, ORCA_TERMINAL_HANDLE: handle, BANK_DISPATCH: '' }, async () => {
      const p = await loadPlugin({
        directory: wt,
        get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
      });
      await p.tools['execute.after']({
        tool: 'bash',
        sessionID: botSid,
        input: { command },
        status: 'completed',
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, result: { dispatchId: `ctx_oc_${form}`, terminal: handle } }) }] },
      });
      assert.equal(readLedger(bank, proj).filter(r => r.action === 'lead').length, 0, `${form}: worker-start writes no lead row`);
      await p.hooks.prompt({ sessionID: leadSid, prompt: { text: kickoff } });
      const rows = readLedger(bank, proj);
      const leads = rows.filter(r => r.action === 'lead');
      assert.equal(leads.length, 1, form);
      assert.equal(leads[0].cli, 'opencode', form);
      assert.equal(leads[0].actor, handle, form);
      assert.equal(leads[0].session, leadSid, form);
      assert.equal(leads[0].role, 'lead', form);
      assert.equal(leads[0].item, 'feat-ledger', form);
      assert.equal(leads[0].detail, 'via=prompt', form);
      assert.deepEqual(leads[0].meta, { via: 'prompt' }, form);
      const dispatchRows = rows.filter(r => r.action === 'dispatch');
      assert.equal(dispatchRows.length, form === 'script' ? 0 : 1, form);
      assert.ok(dispatchRows.every(r => r.role === 'lead'), form);
      assert.equal(readRoleEntry(handle, bank)?.role, 'lead', form);
      assert.equal(readRoleEntry(handle, bank)?.item, 'feat-ledger', form);
      await p.dispose();
    });
  }
});

test('an adapter error log line carries the event and session it receives', async () => {
  const { bank, wt, env } = ledgerSandbox('oc-log-');
  const sid = 'ses_demo_log_line';
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  try {
    await withEnv({ ...env, MEMORY_BANK: bank }, async () => {
      const p = await loadPlugin({
        directory: wt,
        get: async () => { throw new Error('sentinel session boom'); },
      });
      try {
        await contextText(p, sid);
      } finally {
        await p.dispose();
      }
    });
  } finally {
    console.error = origError;
  }
  const line = lines.find(l => l.includes('sentinel session boom'));
  assert.ok(line, `expected error line, got ${JSON.stringify(lines)}`);
  assert.match(line, /\[event=session\.get\]/);
  assert.match(line, /\[session=ses_demo_log_line\]/);
});

test('setup cleanup: dispose runs on its registration object and one throwing dispose does not stop the others', async () => {
  const mod: unknown = await import(new URL('./bank.js', import.meta.url).href);
  const plugin = (mod as { default?: { setup?: (ctx: unknown) => Promise<() => Promise<void>> } }).default;
  assert.ok(plugin && typeof plugin.setup === 'function');
  class Reg {
    name: string;
    disposed = false;
    constructor(name: string) { this.name = name; }
    async dispose() {
      this.disposed = true;
      if (this.name === 'context') throw new Error('dispose boom');
    }
  }
  const regs: Reg[] = [];
  const hook = (name: string) => { const r = new Reg(name); regs.push(r); return r; };
  const dir = tmp('oc-dispose-');
  const ctx = {
    location: { directory: dir },
    session: {
      hook: (n: string) => hook(n),
      get: async () => ({ location: { directory: dir }, agent: 'build' }),
      context: async () => ({ data: [] }),
    },
    tool: { hook: (n: string) => hook(n) },
    permission: { hook: (n: string) => hook(n) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  };
  const dispose = await plugin.setup(ctx);
  await dispose();
  assert.deepEqual(regs.map(r => r.name), ['context', 'prompt', 'execute.before', 'execute.after', 'evaluate', 'compaction']);
  assert.ok(regs.every(r => r.disposed), JSON.stringify(regs.map(r => [r.name, r.disposed])));
});

const SERVER_CHILD = (adapterUrl: string) => `
import plugin from ${JSON.stringify(adapterUrl)};
const repo = process.env.OC_TEST_REPO;
const sid = process.env.OC_TEST_SID;
const hooks = {};
const ctx = {
  location: { directory: repo },
  session: {
    hook: (name, fn) => { hooks[name] = fn; },
    get: async () => ({ location: { directory: repo }, agent: 'build' }),
    context: async () => ({ data: [] }),
  },
  tool: { hook: () => {} },
  permission: { hook: () => {} },
  event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
};
const dispose = await plugin.setup(ctx);
const e = { sessionID: sid, system: [] };
try { await hooks.context(e); } finally { await dispose(); }
process.stdout.write(JSON.stringify(e.system.map(x => x.text).join('\\n')));
`;

test('opencode adapter reads its session handles from MEMORY_BANK, the config bank link, or ~/bank', () => {
  const adapterUrl = new URL('./bank.js', import.meta.url).href;
  const sid = 'ses_root_oc';
  const handle = 'term_root_oc';
  const repo = mkrepo('oc-root-proj', 'main');
  const makeBank = (bank: string) => {
    put(bank, 'me.md', '## Replies\n- REPLIES_ROOT\n\n## Decisions\n- DECISIONS_ROOT\n\n## Before acting\n- WORK_ROOT\n');
    put(bank, 'groups/cds/group.json', JSON.stringify({ repos: [repo], bots: [] }));
    put(bank, 'groups/cds/guide.md', '## Guide\n- GUIDE_ROOT\n');
    writeRoleEntry(handle, 'implementer', { bank });
    put(bank, '.cache/opencode-session-handles/' + sid + '.json', JSON.stringify({ sessionId: sid, handle, writtenAt: new Date().toISOString() }));
  };
  const nodeBin = dirname(process.execPath);
  const baseEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${nodeBin}:${process.env.PATH}`, OC_TEST_REPO: repo, OC_TEST_SID: sid };
    for (const k of ['MEMORY_BANK', 'ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_LAUNCH', 'ORCA_AGENT_SESSION_ID', 'ORCA_STRUCTURED_SESSION', 'BANK_DISPATCH']) delete env[k];
    return env;
  };

  const bank1 = join(tmp('oc-root-membank-'), 'bank');
  makeBank(bank1);
  const env1 = { ...baseEnv(), HOME: join(tmp('oc-root-membank-home-'), 'home'), MEMORY_BANK: bank1 };

  const bank2 = join(tmp('oc-root-link-'), 'bank');
  makeBank(bank2);
  const home2 = join(tmp('oc-root-link-home-'), 'home');
  mkdirSync(join(home2, '.config', 'luna-bank'), { recursive: true });
  symlinkSync(bank2, join(home2, '.config', 'luna-bank', 'bank'));
  const env2 = { ...baseEnv(), HOME: home2 };

  const home3 = join(tmp('oc-root-default-home-'), 'home');
  const bank3 = join(home3, 'bank');
  makeBank(bank3);
  const env3 = { ...baseEnv(), HOME: home3 };

  const cases: Array<[string, NodeJS.ProcessEnv]> = [['MEMORY_BANK', env1], ['config link', env2], ['default ~/bank', env3]];
  for (const [name, env] of cases) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', SERVER_CHILD(adapterUrl), 'serve'], { cwd: repo, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const text = JSON.parse(r.stdout);
    assert.match(text, /WORK_ROOT/, name);
    assert.doesNotMatch(text, /REPLIES_ROOT|DECISIONS_ROOT/, name);
  }
});

test('opencode adapter imports and setup succeeds when config/defaults.json is missing, while roots still throws for CLI', () => {
  const root = tmp('oc-nocfg-');
  const src = dirname(new URL(import.meta.url).pathname);
  mkdirSync(join(root, 'adapters/opencode'), { recursive: true });
  mkdirSync(join(root, 'bin/infra'), { recursive: true });
  copyFileSync(join(src, 'bank.js'), join(root, 'adapters/opencode/bank.js'));
  copyFileSync(join(src, 'bank.ts'), join(root, 'adapters/opencode/bank.ts'));
  for (const f of ['config.ts', 'detach.ts', 'roots.ts']) copyFileSync(join(src, '../../bin/infra', f), join(root, 'bin/infra', f));
  const adapter = pathToFileURL(join(root, 'adapters/opencode/bank.js')).href;
  const child = `
import plugin from ${JSON.stringify(adapter)};
const hooks = {};
const ctx = {
  location: { directory: process.cwd() },
  session: { hook: (n, f) => { hooks[n] = f; }, get: async () => ({ location: { directory: process.cwd() }, agent: 'build' }), context: async () => ({ data: [] }) },
  tool: { hook: () => {} },
  permission: { hook: () => {} },
  event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
};
const dispose = await plugin.setup(ctx);
const e = { sessionID: 'ses_nocfg', system: [] };
await hooks.context(e);
await dispose();
process.stdout.write(JSON.stringify({ system: e.system }));
`;
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'home'), MEMORY_BANK: join(root, 'bank') };
  for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_AGENT_LAUNCH', 'ORCA_AGENT_SESSION_ID', 'BANK_DISPATCH']) delete env[k];
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { system: [] });
  assert.match(r.stderr, /bank: config:.*config\/defaults\.json/);

  const roots = pathToFileURL(join(root, 'bin/infra/roots.ts')).href;
  const c = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(roots)}); m.bankDir();`], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /config\/defaults\.json missing or unparsable/);
});

test('opencode mid-turn lead warning uses 300k default and per-CLI > generic > default env precedence', async () => {
  const runCase = async (
    name: string,
    tokens: number,
    envPatch: Record<string, string | undefined>,
  ): Promise<Array<{ type?: string; text?: string }>> => {
    const { bank, wt, env } = ledgerSandbox(`oc-lead-ctx-${name}-`);
    const handle = `term_oc_ctx_${name}_${process.pid}`;
    const sid = `ses_oc_ctx_${name}_${process.pid}`;
    writeRoleEntry(handle, 'lead', { bank });
    let content: Array<{ type?: string; text?: string }> = [];
    await withEnv({
      ...env,
      MEMORY_BANK: bank,
      ORCA_TERMINAL_HANDLE: handle,
      BANK_DISPATCH: '',
      BANK_CTX_LEAD_HANDOFF_TOKENS: undefined,
      BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: undefined,
      ...envPatch,
    }, async () => {
      const p = await loadPlugin({
        directory: wt,
        get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
      });
      await p.emit({ type: 'session.step.ended', data: { sessionID: sid, tokens: { input: tokens } } });
      await new Promise(r => setTimeout(r, 30));
      content = [{ type: 'text', text: 'ok' }];
      await p.tools['execute.after']({
        tool: 'read',
        sessionID: sid,
        input: { path: 'README.md' },
        status: 'completed',
        result: { content },
      });
      await p.dispose();
    });
    return content;
  };

  assert.equal((await runCase('default-250k', 250000, {})).length, 1, 'silent at 250k under 300k opencode default');
  const warn300 = await runCase('default-300k', 300000, {});
  assert.equal(warn300.length, 2, 'warns at 300k under opencode default');
  assert.match(warn300[1].text ?? '', /HANDOFF REQUIRED/);

  assert.equal((await runCase('generic-below', 239999, { BANK_CTX_LEAD_HANDOFF_TOKENS: '240000' })).length, 1, 'generic env below limit stays silent');
  const genericHit = await runCase('generic-at', 240000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '240000' });
  assert.equal(genericHit.length, 2, 'generic env overrides opencode default');
  assert.match(genericHit[1].text ?? '', /HANDOFF REQUIRED/);

  assert.equal((await runCase('percli-over-generic', 245000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '240000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '260000' })).length, 1, 'per-CLI env overrides generic env');
  const perCliHit = await runCase('percli-at', 260000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '240000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '260000' });
  assert.equal(perCliHit.length, 2, 'per-CLI env fires at its limit');
  assert.match(perCliHit[1].text ?? '', /HANDOFF REQUIRED/);

  assert.equal((await runCase('invalid-percli', 250000, { BANK_CTX_LEAD_HANDOFF_TOKENS: '240000', BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: '0' })).length, 2, 'invalid per-CLI env falls back to generic env');
});

test('context: an opencode top-level worker gets the context-check handoff mid-turn and on execution, a real subagent gets none', async () => {
  const markerFiles = (sid: string) => {
    const san = sid.replace(/\W/g, '');
    return [join(tmpdir(), `bank-ctx-guard-${san}`), join(tmpdir(), `bank-ctx-dispatch-${san}`), join(tmpdir(), `bank-turns-${san}`)];
  };
  const clean = (sid: string) => { for (const f of markerFiles(sid)) rmSync(f, { force: true }); };

  const workerBin = (handle: string, log: string) => {
    const bin = join(tmp('oc-wctx-bin-'), 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nprintf '%s\\n' '${JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'dispatched', agentTerminalHandle: handle }] } })}'\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    return bin;
  };

  for (const via of ['tool', 'execution'] as const) {
    const { bank, wt, env } = ledgerSandbox(`oc-worker-ctx-${via}-`);
    const handle = `term_oc_wctx_${via}_${process.pid}`, sid = `ses_oc_wctx_${via}_${process.pid}`;
    const log = join(tmp('oc-wctx-log-'), 'orca.log');
    const bin = workerBin(handle, log);
    let warning = '';
    try {
      await withEnv({
        ...env, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: handle, BANK_DISPATCH: '',
        BANK_CTX_LEAD_HANDOFF_TOKENS: undefined, BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: undefined,
      }, async () => {
        const p = await loadPlugin({
          directory: wt,
          get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }),
        });
        await p.emit({ type: 'session.step.ended', data: { sessionID: sid, tokens: { input: 300000 } } });
        await new Promise(r => setTimeout(r, 30));
        if (via === 'tool') {
          const content: Array<{ type?: string; text?: string }> = [{ type: 'text', text: 'ok' }];
          await p.tools['execute.after']({
            tool: 'read',
            sessionID: sid,
            input: { path: 'README.md' },
            status: 'completed',
            result: { content },
          });
          assert.equal(content.length, 2, 'worker gets one mid-turn handoff');
          warning = content[1].text ?? '';
        } else {
          p.emit(ev('session.execution.succeeded', sid));
          warning = await pollUntil(async () => {
            const out = await contextText(p, sid);
            return /past the worker limit/.test(out) ? out : null;
          }) ?? '';
        }
        await p.dispose();
      });
      assert.match(warning, /past the worker limit\. HANDOFF REQUIRED/);
      assert.match(warning, /\.bank-handoff\.md/);
    } finally {
      clean(sid);
    }
  }

  const { bank, wt, env } = ledgerSandbox('oc-sub-ctx-');
  const handle = `term_oc_sctx_${process.pid}`, sid = `ses_oc_sctx_${process.pid}`;
  const log = join(tmp('oc-sctx-log-'), 'orca.log');
  const bin = workerBin(handle, log);
  try {
    await withEnv({
      ...env, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: handle, BANK_DISPATCH: '',
      BANK_CTX_LEAD_HANDOFF_TOKENS: undefined, BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: undefined,
    }, async () => {
      const p = await loadPlugin({
        directory: wt,
        get: async () => ({ ...fx('session.get'), location: { directory: wt }, parentID: 'ses_parent_ctx', agent: 'explore' }),
      });
      await p.emit({ type: 'session.step.ended', data: { sessionID: sid, tokens: { input: 300000 } } });
      await new Promise(r => setTimeout(r, 30));
      const content: Array<{ type?: string; text?: string }> = [{ type: 'text', text: 'ok' }];
      await p.tools['execute.after']({
        tool: 'read',
        sessionID: sid,
        input: { path: 'README.md' },
        status: 'completed',
        result: { content },
      });
      p.emit(ev('session.execution.succeeded', sid));
      await new Promise(r => setTimeout(r, 100));
      await p.dispose();
      assert.equal(content.length, 1, 'subagent gets no context-check warning');
    });
    assert.equal(existsSync(log), false, 'subagent asks Orca nothing');
  } finally {
    clean(sid);
  }
});

test('context: an opencode worker gets the mid-turn handoff on a failed tool and on a result with no content', async () => {
  const markerFiles = (sid: string) => {
    const san = sid.replace(/\W/g, '');
    return [join(tmpdir(), `bank-ctx-guard-${san}`), join(tmpdir(), `bank-ctx-dispatch-${san}`), join(tmpdir(), `bank-turns-${san}`)];
  };
  const { bank, wt, env } = ledgerSandbox('oc-worker-outcome-');
  const handle = `term_oc_outcome_${process.pid}`;
  const log = join(tmp('oc-outcome-log-'), 'orca.log');
  const bin = join(tmp('oc-outcome-bin-'), 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nprintf '%s\\n' '${JSON.stringify({ ok: true, result: { workers: [{ dispatchStatus: 'dispatched', agentTerminalHandle: handle }] } })}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const sids = [`ses_oc_outcome_fail_${process.pid}`, `ses_oc_outcome_nocontent_${process.pid}`];
  try {
    await withEnv({
      ...env, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, ORCA_TERMINAL_HANDLE: handle, BANK_DISPATCH: '',
      BANK_CTX_LEAD_HANDOFF_TOKENS: undefined, BANK_CTX_LEAD_HANDOFF_TOKENS_OPENCODE: undefined,
    }, async () => {
      const p = await loadPlugin({ directory: wt, get: async () => ({ ...fx('session.get'), location: { directory: wt }, agent: 'build' }) });
      await p.emit({ type: 'session.step.ended', data: { sessionID: sids[0], tokens: { input: 300000 } } });
      await p.emit({ type: 'session.step.ended', data: { sessionID: sids[1], tokens: { input: 300000 } } });
      await new Promise(r => setTimeout(r, 30));
      const failed = {
        tool: 'read',
        sessionID: sids[0],
        input: { path: 'README.md' },
        status: 'error',
        result: { content: [{ type: 'text', text: 'boom' }] },
      };
      await p.tools['execute.after'](failed);
      const failedText = (failed.result.content as Array<{ text?: string }>).map(c => c.text ?? '').join('\n');
      assert.match(failedText, /past the worker limit\. HANDOFF REQUIRED/, 'failed tool still carries the worker handoff');
      const noContent = {
        tool: 'read',
        sessionID: sids[1],
        input: { path: 'README.md' },
        status: 'completed',
        result: { output: 'plain' },
      };
      await p.tools['execute.after'](noContent);
      const result = noContent.result as { content?: Array<{ text?: string }> };
      assert.ok(Array.isArray(result.content), 'result without content gets a content array');
      const noContentText = (result.content ?? []).map(c => c.text ?? '').join('\n');
      assert.match(noContentText, /past the worker limit\. HANDOFF REQUIRED/, 'result without content still carries the worker handoff');
      await p.dispose();
    });
  } finally {
    for (const sid of sids) for (const f of markerFiles(sid)) rmSync(f, { force: true });
  }
});

test('role: a structured worker server keeps ORCA_AGENT_SESSION_ID for its own session and not for an owner session on the same server', () => {
  const repo = mkrepo('oc-structured-share');
  const bank = groupBank(repo, 'oc-structured-share-');
  const bin = fakeBin([{ agentTerminalHandle: 'structworker_share', dispatchStatus: 'dispatched', resource: { endpointIncarnation: 'structured:share-123' } }]);
  const adapterUrl = new URL('./bank.js', import.meta.url).href;
  const child = `
import plugin from ${JSON.stringify(adapterUrl)};
const repo = process.env.OC_TEST_REPO;
const hooks = {};
const ctx = {
  location: { directory: repo },
  session: {
    hook: (n, f) => { hooks[n] = f; },
    get: async () => ({ location: { directory: repo }, agent: 'build' }),
    context: async () => ({ data: [] }),
  },
  tool: { hook: () => {} },
  permission: { hook: () => {} },
  event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
};
const dispose = await plugin.setup(ctx);
const out = [];
for (const sid of process.env.OC_TEST_SIDS.split(',')) {
  const e = { sessionID: sid, system: [] };
  await hooks.context(e);
  out.push(e.system.map(x => x.text).join('\\n'));
}
await dispose();
process.stdout.write(JSON.stringify(out));
`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(tmp('oc-structured-share-home-'), 'home'),
    MEMORY_BANK: bank,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: '',
    ORCA_AGENT_LAUNCH: '',
    ORCA_AGENT_SESSION_ID: 'share-123',
    ORCA_STRUCTURED_SESSION: '1',
    BANK_DISPATCH: '',
    OC_TEST_REPO: repo,
    OC_TEST_SIDS: 'ses_oc_share_worker,ses_oc_share_owner',
  };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child, 'serve'], { cwd: repo, env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  const [worker, owner] = JSON.parse(r.stdout) as string[];
  assert.match(worker, /BEFORE_ACTING_WORD/);
  assert.doesNotMatch(worker, /REPLIES_WORD|# Group memory protocol/);
  assert.match(owner, /REPLIES_WORD/);
  assert.match(owner, /# Group memory protocol/);
});
