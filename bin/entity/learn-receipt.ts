// Learn receipt entity: the one owner of learn run receipt files and their validation.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bankDir } from '../infra/roots.ts';
import { writeAtomic } from '../infra/fs.ts';
import { DATE_RE } from '../infra/time.ts';
import { cacheRoot, initCacheDir } from './cache.ts';

export const LEARN_RECEIPT_VERSION = 1;
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;

const learnReceiptsDir = (bank: string = bankDir()) => join(cacheRoot(bank), 'group-learn', 'receipts');

export function receiptPath(date: string, runId: string, bank: string = bankDir()) {
  if (typeof date !== 'string' || !DATE_RE.test(date)) {
    throw new Error(`invalid receipt date ${String(date)} (expected YYYY-MM-DD)`);
  }
  if (typeof runId !== 'string' || !SAFE_RUN_ID_RE.test(runId)) {
    throw new Error(`invalid receipt runId ${String(runId)}`);
  }
  return join(learnReceiptsDir(bank), `${date}-${runId}.json`);
}

function isProposalRef(v: unknown) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, any>;
  return typeof r.day === 'string' && DATE_RE.test(r.day) && Number.isInteger(r.number) && r.number >= 1;
}

function validateReceipt(receipt: Record<string, any>) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw new Error('receipt must be an object');
  }
  if (receipt.version !== LEARN_RECEIPT_VERSION) {
    throw new Error(`invalid receipt version ${String(receipt.version)}`);
  }
  if (typeof receipt.date !== 'string' || !DATE_RE.test(receipt.date)) {
    throw new Error(`invalid receipt date ${String(receipt.date)}`);
  }
  if (typeof receipt.runId !== 'string' || !SAFE_RUN_ID_RE.test(receipt.runId)) {
    throw new Error(`invalid receipt runId ${String(receipt.runId)}`);
  }
  if (typeof receipt.startedAt !== 'string' || !Number.isFinite(Date.parse(receipt.startedAt))) {
    throw new Error('receipt startedAt must be an ISO timestamp');
  }
  if (typeof receipt.finishedAt !== 'string' || !Number.isFinite(Date.parse(receipt.finishedAt))) {
    throw new Error('receipt finishedAt must be an ISO timestamp');
  }
  if (typeof receipt.ok !== 'boolean') {
    throw new Error('receipt ok must be a boolean');
  }
  if (!Array.isArray(receipt.groups)) {
    throw new Error('receipt groups must be an array');
  }
  for (const g of receipt.groups) {
    if (!g || typeof g !== 'object' || typeof g.group !== 'string' || !g.group) {
      throw new Error('receipt group entry must have a group name');
    }
    if (typeof g.status !== 'string' || !g.status) {
      throw new Error(`receipt group ${g.group}: status is required`);
    }
    for (const key of ['created', 'updated', 'previouslyCommitted']) {
      if (!Array.isArray(g[key]) || !g[key].every(isProposalRef)) {
        throw new Error(`receipt group ${g.group}: ${key} must be an array of {day, number}`);
      }
    }
    if (!Array.isArray(g.errors)) {
      throw new Error(`receipt group ${g.group}: errors must be an array`);
    }
  }
}

export function writeReceipt(receipt: Record<string, any>, bank: string = bankDir()) {
  validateReceipt(receipt);
  initCacheDir(bank);
  mkdirSync(learnReceiptsDir(bank), { recursive: true, mode: 0o700 });
  const target = receiptPath(receipt.date, receipt.runId, bank);
  writeAtomic(target, JSON.stringify(receipt, null, 2) + '\n');
  return target;
}

export function readReceipt(date: string, runId: string, bank: string = bankDir()) {
  const target = receiptPath(date, runId, bank);
  if (!existsSync(target)) return null;
  const parsed = JSON.parse(readFileSync(target, 'utf8'));
  validateReceipt(parsed);
  return parsed;
}

export function countReceipts(bank: string = bankDir()) {
  const dir = learnReceiptsDir(bank);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter(f => f.endsWith('.json') && !f.endsWith('.verified.json')).length;
}
