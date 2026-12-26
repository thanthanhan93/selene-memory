import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, mkrepo, mkbank, spawnBank } from '../../testkit.mjs';
import { workerStates, workerFlags } from './worker-state.mjs';
import { appendAction } from '../../entity/action-ledger.mjs';
import { linkText } from '../../entity/backlog.mjs';

const SHOW = {
  dispatch: {
    depth: 1,
    creatorDispatchId: null,
    retryOfDispatchId: null,
    followUpOf: null,
    dispatchedAt: '2026-12-24T10:00:00Z',
    completedAt: null,
    runId: 'run1',
    taskId: 'task1',
  },
  worker: { startOptions: { launch: { effective: { agent: 'claude', model: 'sonnet' } } } },
  projection: { stage: { activity: 'working', modelWait: { since: 1000 } } },
};

const CHILD_SHOW = {
  dispatch: {
    depth: 2,
    creatorDispatchId: 'ctx_lead',
    retryOfDispatchId: null,
    followUpOf: null,
    dispatchedAt: '2026-12-24T10:01:00Z',
    completedAt: null,
    runId: 'run1',
    taskId: 'task2',
  },
  worker: { startOptions: { launch: { effective: { agent: 'claude', model: 'sonnet' } } } },
  projection: {},
};

/** @param {Array<Record<string, unknown>>} workers */
function fakeOrca(workers) {
  return async (/** @type {string[]} */ args) => {
    if (args[1] === 'worker-list') return { workers };
    if (args[1] === 'worker-show') return args[3] === 'ctx_child' ? CHILD_SHOW : SHOW;
    if (args[1] === 'task-list') return { tasks: [] };
    return null;
  };
}

const LEAD_ITEMS = [{ id: 'item-1', checkout: '/repo/.worktrees/item-1', owner: 'item-1', status: 'running' }];

const leadWorker = (/** @type {string} */ state, /** @type {string} */ liveness) => ({
  dispatchId: 'ctx_lead',
  state,
  liveness,
  workspace: 'w::/repo/.worktrees/item-1',
  itemId: 'item-1',
  terminal: 'term_lead',
});

const childWorker = (/** @type {string} */ state, /** @type {string} */ liveness) => ({
  dispatchId: 'ctx_child',
  state,
  liveness,
  workspace: 'w::/repo/.worktrees/item-1-extra',
  terminal: 'term_child',
});

test('workerStates with lead stopped yields lead stopped and no live worker flags', async () => {
  const bank = tmp();
  const ws = await workerStates('p', {
    bank,
    orca: fakeOrca([leadWorker('stopped', 'dead')]),
    items: LEAD_ITEMS,
  });
  assert.ok(ws);
  assert.equal(ws.get('item-1')?.leads.length, 1);
  assert.equal(ws.get('item-1')?.leads[0].state, 'stopped');
  assert.deepEqual(workerFlags(ws.get('item-1'), 'running'), ['lead stopped', 'no live worker']);
});

test('workerStates with a dead child reports N worker dead while a live lead stays quiet', async () => {
  const bank = tmp();
  const workers = [leadWorker('running', 'live'), childWorker('failed', 'dead')];
  const ws = await workerStates('p', {
    bank,
    orca: fakeOrca(workers),
    items: LEAD_ITEMS,
  });
  assert.ok(ws);
  const lead = ws.get('item-1')?.leads[0];
  assert.equal(lead.state, 'running');
  assert.equal(lead.children?.length, 1);
  assert.equal(lead.children?.[0].state, 'failed');
  assert.deepEqual(workerFlags(ws.get('item-1'), 'running'), ['1 worker dead']);
});

test('workerStates: a failed subagent child does not count as a dead worker; Orca dead children still do', async () => {
  const bank = tmp();
  appendAction({
    action: 'dispatch', project: 'p', cli: 'claude', session: 'ses-parent', actor: 'term_lead', role: 'implementer', item: 'item-1', detail: '',
    meta: { via: 'subagent', child_session: 'child-sub-1', dispatch_id: null },
  }, { bank, now: new Date() });
  appendAction({
    action: 'unit:done', project: 'p', cli: 'claude', session: 'ses-parent', actor: 'term_lead', role: 'implementer', item: 'item-1', detail: '',
    meta: { via: 'subagent', child_session: 'child-sub-1', dispatch_id: null, status: 'failed' },
  }, { bank, now: new Date() });
  const ws = await workerStates('p', {
    bank,
    orca: fakeOrca([leadWorker('running', 'live')]),
    items: LEAD_ITEMS,
  });
  assert.ok(ws);
  const lead = ws.get('item-1')?.leads[0];
  assert.equal(lead.children?.length, 1);
  assert.equal(lead.children?.[0].state, 'failed');
  assert.deepEqual(workerFlags(ws.get('item-1'), 'running'), []);
});

test('workerStates with a succeeded lead and no live workers reports no live worker only', async () => {
  const bank = tmp();
  const ws = await workerStates('p', {
    bank,
    orca: fakeOrca([leadWorker('succeeded', 'dead')]),
    items: LEAD_ITEMS,
  });
  assert.ok(ws);
  assert.equal(ws.get('item-1')?.leads[0].state, 'succeeded');
  assert.deepEqual(workerFlags(ws.get('item-1'), 'running'), ['no live worker']);
});

test('workerStates with a live lead yields no flags; missing orca and non-running status yield none', async () => {
  const bank = tmp();
  const ws = await workerStates('p', {
    bank,
    orca: fakeOrca([leadWorker('running', 'live')]),
    items: LEAD_ITEMS,
  });
  assert.ok(ws);
  assert.deepEqual(workerFlags(ws.get('item-1'), 'running'), []);
  assert.deepEqual(workerFlags(ws.get('item-1'), 'ready'), []);
  assert.deepEqual(workerFlags(null, 'running'), []);
  const none = await workerStates('p', { bank, orca: async () => null, items: LEAD_ITEMS });
  assert.equal(none, null);
});

test('workerFlags omits lead stopped when another lead is live', () => {
  const summary = {
    leads: [
      { state: 'failed', liveness: 'dead', children: [] },
      { state: 'running', liveness: 'live', children: [] },
    ],
  };
  assert.deepEqual(workerFlags(summary, 'running'), []);
});

test('backlog list shows Orca worker flags from the orca binary on PATH', () => {
  const bank = mkbank();
  const repo = mkrepo('ws-proj', 'main');
  const bd = join(bank, 'work', 'ws-proj', 'backlog');
  mkdirSync(bd, { recursive: true });
  put(bank, 'work/ws-proj/backlog/item-1.md', '---\nkind: feat\nstatus: running\nassignee: agent-1\n---\n# Worker item\nIntent: runs\nTodo:\n');
  put(bank, 'work/ws-proj/backlog/item-1.claim', linkText('item-1', repo));

  const wt = join(repo, '.worktrees', 'item-1');
  const bin = join(tmp(), 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), [
    '#!/bin/sh',
    'if [ "$1" = "orchestration" ] && [ "$2" = "worker-list" ]; then printf "%s" "$FAKE_LIST";',
    'elif [ "$1" = "orchestration" ] && [ "$2" = "worker-show" ]; then printf "%s" "$FAKE_SHOW";',
    'elif [ "$1" = "orchestration" ] && [ "$2" = "task-list" ]; then printf \'{"ok":true,"result":{"tasks":[]}}\';',
    'else exit 1; fi',
    '',
  ].join('\n'));
  chmodSync(join(bin, 'orca'), 0o755);
  const listJson = JSON.stringify({
    ok: true,
    result: {
      workers: [{ dispatchId: 'ctx_lead', state: 'stopped', liveness: 'dead', workspace: `w::${wt}`, itemId: 'item-1', terminal: 'term_lead' }],
    },
  });
  const showJson = JSON.stringify({
    ok: true,
    result: {
      dispatch: { depth: 1, creatorDispatchId: null, retryOfDispatchId: null, followUpOf: null, dispatchedAt: '2026-12-24T10:00:00Z', completedAt: null, runId: 'run1', taskId: 'task1' },
      worker: { startOptions: { launch: { effective: { agent: 'claude', model: 'sonnet' } } } },
      projection: {},
    },
  });
  const r = spawnBank(['backlog', 'list'], {
    cwd: repo,
    env: { ...process.env, MEMORY_BANK: bank, PATH: `${bin}:${process.env.PATH}`, FAKE_LIST: listJson, FAKE_SHOW: showJson },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^- item-1: .*\[feat\] \[running\] .*\[lead stopped\] \[no live worker\]/m);
});
