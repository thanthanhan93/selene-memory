import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT_DIR, tmp } from './setup-helpers.ts';

const SCRIPT = join(ROOT_DIR, 'prompts', 'bots', 'skills', 'start-lead', 'start-lead.sh');

function stubOrca(payload: object): string {
  const dir = tmp('stub-orca-');
  const bin = join(dir, 'orca');
  const jsonFile = join(dir, 'ps.json');
  writeFileSync(jsonFile, JSON.stringify(payload));
  writeFileSync(bin, `#!/usr/bin/env bash\nif [[ "$1" == "worktree" && "$2" == "ps" ]]; then\n  cat "${jsonFile}"\n  exit 0\nfi\necho "unexpected args: $*" >&2\nexit 2\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function runCheck(cwd: string, wtPath: string, orcaBin: string) {
  return spawnSync('/bin/bash', [SCRIPT, 'check-worktree', wtPath], {
    cwd,
    env: { ...process.env, ORCA_CLI_COMMAND: orcaBin },
    encoding: 'utf8',
  });
}

test('start-lead.sh check-worktree passes for a worktree owned by the bot matching current botHome directory', () => {
  const home = realpathSync(tmp('bot-home-'));
  const wt = realpathSync(tmp('wt-owned-'));
  const orca = stubOrca({
    result: {
      worktrees: [
        { path: home, botHome: true, bot: 'HelperBot' },
        { path: wt, bot: 'HelperBot' },
      ],
    },
  });
  const r = runCheck(home, wt, orca);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /OK: worktree is under bot HelperBot:/);
});

test('start-lead.sh check-worktree fails for a worktree owned by another bot', () => {
  const home = realpathSync(tmp('bot-home-'));
  const wt = realpathSync(tmp('wt-other-'));
  const orca = stubOrca({
    result: {
      worktrees: [
        { path: home, botHome: true, bot: 'HelperBot' },
        { path: wt, bot: 'OtherBot' },
      ],
    },
  });
  const r = runCheck(home, wt, orca);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /FAIL: worktree is not under bot HelperBot \(found: OtherBot\)/);
});

test('start-lead.sh check-worktree fails for a worktree with no bot', () => {
  const home = realpathSync(tmp('bot-home-'));
  const wt = realpathSync(tmp('wt-nobot-'));
  const orca = stubOrca({
    result: {
      worktrees: [
        { path: home, botHome: true, bot: 'HelperBot' },
        { path: wt },
      ],
    },
  });
  const r = runCheck(home, wt, orca);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /FAIL: worktree is not under bot HelperBot \(found: no bot\)/);
});

test('start-lead.sh check-worktree fails for an unlisted worktree path', () => {
  const home = realpathSync(tmp('bot-home-'));
  const wt = join(tmp('wt-missing-'), 'absent');
  const orca = stubOrca({
    result: {
      worktrees: [
        { path: home, botHome: true, bot: 'HelperBot' },
      ],
    },
  });
  const r = runCheck(home, wt, orca);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /FAIL: worktree is not under bot HelperBot \(found: not listed\)/);
});

test('start-lead.sh check-worktree fails when cwd is not a botHome entry or lacks a bot name', () => {
  const home = realpathSync(tmp('bot-home-'));
  const wt = realpathSync(tmp('wt-any-'));
  const nonHome = stubOrca({
    result: {
      worktrees: [
        { path: home, bot: 'HelperBot' },
        { path: wt, bot: 'HelperBot' },
      ],
    },
  });
  const r1 = runCheck(home, wt, nonHome);
  assert.equal(r1.status, 1, r1.stdout + r1.stderr);
  assert.match(r1.stderr, /FAIL: no botHome entry with a bot name matches current directory/);

  const noNameDir = realpathSync(tmp('bot-home-noname-'));
  mkdirSync(noNameDir, { recursive: true });
  const noName = stubOrca({
    result: {
      worktrees: [
        { path: noNameDir, botHome: true },
        { path: wt, bot: 'HelperBot' },
      ],
    },
  });
  const r2 = runCheck(noNameDir, wt, noName);
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  assert.match(r2.stderr, /FAIL: no botHome entry with a bot name matches current directory/);
});
