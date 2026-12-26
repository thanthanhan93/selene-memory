import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkrepo, tmp, g } from '../bin/testkit.ts';
import { linkText } from '../bin/entity/backlog.ts';
import { readActions } from '../bin/entity/action-ledger.ts';

export function ledgerSandbox(prefix = 'adapter-') {
  const root = tmp(prefix);
  const bank = join(root, 'bank');
  const proj = 'demo-proj';
  const repo = mkrepo(proj, 'main');
  const wt = join(root, 'wt');
  g(repo, 'worktree', 'add', '-q', wt, '-b', 'feat-ledger');
  mkdirSync(join(bank, 'work', proj, 'backlog'), { recursive: true });
  writeFileSync(join(bank, 'work', proj, 'backlog', 'feat-ledger.md'), '# Feat Ledger\n');
  writeFileSync(join(bank, 'work', proj, 'backlog', 'feat-ledger.claim'), linkText('feat-ledger', repo));
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'orca'), '#!/bin/sh\nexit 1\n');
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'orca'), 0o755);
  chmodSync(join(bin, 'gh'), 0o755);
  const env = {
    ...process.env,
    MEMORY_BANK: bank,
    PATH: `${bin}:${process.env.PATH}`,
    ORCA_TERMINAL_HANDLE: '',
    ORCA_AGENT_LAUNCH: '',
    ORCA_AGENT_SESSION_ID: '',
    ORCA_STRUCTURED_SESSION: '',
    BANK_DISPATCH: '',
    CLAUDECODE: '',
  };
  return { root, bank, repo, wt, proj, bin, env };
}

export const readLedger = (bank: string, proj: string) => readActions({ project: proj, bank });

export function contextBank(repo: string, prefix = 'ctx-bank-') {
  const bank = join(tmp(prefix), 'bank');
  return { bank, repo };
}
