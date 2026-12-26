#!/usr/bin/env node
// Tool: drives the Gemini macOS app via orca computer and prints the answer. Run: node tools/ask-gemini/ask-gemini.ts [prompt]. Used by: owner (gemini-research skill).
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfg } from '../../bin/infra/config.ts';
import { takeLock, releaseLock, refreshLock, lockPath, lockToken } from '../../bin/infra/lock.ts';

const BUNDLE_ID = 'com.google.GeminiMacOS';

export const EXIT = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  APP_NOT_RUNNING: 3,
  NO_WINDOW: 4,
  NOT_SIGNED_IN: 5,
  QUOTA_EXCEEDED: 6,
  TIMED_OUT: 7,
  LOCK_BUSY: 8,
  MODEL_UNAVAILABLE: 9,
};

const MODEL_LABELS: Record<string, string> = {
  neon: 'Neon',
  hydrogen: 'Hydrogen',
};

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const asRecord = (v: unknown): JsonObject => (isRecord(v) ? v : {});
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface TreeNode {
  marker: boolean;
  index: number;
  depth: number;
  raw: string;
  text: string;
  selected: boolean;
  settable: boolean;
  disabled: boolean;
}

export interface RunnerOpts {
  stdin?: string;
  timeoutMs?: number;
}

export type Runner = (args: string[], opts?: RunnerOpts) => Promise<unknown>;

const QUOTA_PATTERNS = [
  /reached (?:your )?(?:usage )?limit/i,
  /usage limit/i,
  /quota (?:exceeded|reached)/i,
  /too many requests/i,
  /limit reached/i,
];

const UI_STOP_ROLES = new Set(['button', 'menu button', 'popover', 'toolbar', 'splitter']);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class GeminiError extends Error {
  exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

const TRUNCATION_MARKER_RE = /^(\t*)\.\.\.\s+\d+\s+more not shown\b/;
const TRUNCATED_TREES = new WeakSet<TreeNode[]>();
const MAX_SUBTREE_EXPANSIONS = 12;

function parseTreeEntries(treeText: unknown): TreeNode[] {
  const entries: TreeNode[] = [];
  for (const rawLine of String(treeText || '').split('\n')) {
    const match = rawLine.match(/^(\t*)(\d+)\s+(.*)$/);
    if (match) {
      const rest = match[3];
      entries.push({
        marker: false,
        index: Number(match[2]),
        depth: match[1].length,
        raw: rawLine,
        text: rest,
        selected: /\(selected\)/.test(rest),
        settable: /\(settable\)/.test(rest),
        disabled: /\(disabled\)/.test(rest),
      });
      continue;
    }
    const markerMatch = rawLine.match(TRUNCATION_MARKER_RE);
    if (markerMatch) {
      entries.push({
        marker: true,
        index: -1,
        depth: markerMatch[1].length,
        raw: rawLine,
        text: rawLine.trim(),
        selected: false,
        settable: false,
        disabled: false,
      });
    }
  }
  return entries;
}

function isInsideSidebar(entries: TreeNode[], pos: number) {
  let depth = entries[pos].depth;
  for (let i = pos - 1; i >= 0; i--) {
    if (entries[i].marker || entries[i].depth >= depth) continue;
    depth = entries[i].depth;
    if (/^list\s+Sidebar\b/i.test(stripMeta(entries[i].text))) return true;
  }
  return false;
}

export function parseTree(treeText: string) {
  const entries = parseTreeEntries(treeText);
  const nodes = entries.filter((e) => !e.marker);
  if (entries.some((e, i) => e.marker && !isInsideSidebar(entries, i))) {
    TRUNCATED_TREES.add(nodes);
  }
  return nodes;
}

const stripMeta = (text: string): string => text
  .replace(/,\s*Secondary Actions:.*$/, '')
  .replace(/,\s*Value:.*$/, '')
  .replace(/\s*\((?:selected|settable|disabled)\)/g, '')
  .trim();

const CONTROL_MATCHERS: Record<string, (n: TreeNode) => boolean> = {
  newChat: (n) => /^button\b/.test(n.text) && /\bNew chat\b/i.test(stripMeta(n.text)),
  input: (n) => n.settable && /^text entry area\b/.test(n.text) && /\bAsk Gemini\b/i.test(stripMeta(n.text)),
  modelPicker: (n) => /^button\b/.test(n.text) && /\bChoose model\b/i.test(stripMeta(n.text)),
  submit: (n) => /^button\b/.test(n.text) && /\bSubmit\b/i.test(stripMeta(n.text)),
  stop: (n) => /^button\b/.test(n.text) && /\bStop(?:\s+(?:generating|response))?\b/i.test(stripMeta(n.text)),
  accountMenu: (n) => /^menu button\b/.test(n.text) && /\bAccount and settings\b/i.test(stripMeta(n.text)),
  signIn: (n) => /^(?:button|text)\b/.test(n.text) && /\bSign in\b/i.test(stripMeta(n.text)),
};

export function findControl(nodes: ReturnType<typeof parseTree>, kind: keyof typeof CONTROL_MATCHERS): TreeNode | null {
  const match = CONTROL_MATCHERS[kind];
  if (!match) return null;
  return nodes.find(match) ?? null;
}

const PRIVACY_FOOTER_RE = /^(?:Your privacy & Gemini|Gemini is AI and can make mistakes\b)/i;

function extractNodeContent(text: string): string {
  const clean = stripMeta(text);
  for (const prefix of ['heading ', 'text ', 'cell ']) {
    if (clean.startsWith(prefix)) return clean.slice(prefix.length).trim();
  }
  return '';
}

const RESPONSE_FEEDBACK_RE = /^button\b.*\b(?:Good response|Bad response|Copy response|Regenerate)\b/i;

function findPromptHeadingIndex(nodes: TreeNode[], prompt: string): number {
  const normalizedPrompt = String(prompt || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalizedPrompt) return -1;
  const prefix = normalizedPrompt.length >= 40 ? normalizedPrompt.slice(0, 40) : '';
  let lastExactIdx = -1;
  let lastPrefixIdx = -1;
  for (let i = 0; i < nodes.length; i++) {
    const clean = stripMeta(nodes[i].text);
    if (!clean.startsWith('heading ')) continue;
    const headingText = clean.slice('heading '.length).replace(/\s+/g, ' ').trim().toLowerCase();
    if (!headingText) continue;
    if (headingText === normalizedPrompt) {
      lastExactIdx = i;
    } else if (prefix && headingText.startsWith(prefix)) {
      lastPrefixIdx = i;
    }
  }
  return lastExactIdx !== -1 ? lastExactIdx : lastPrefixIdx;
}

function findScrollAncestorDepth(nodes: TreeNode[], index: number): number {
  let depth = nodes[index].depth;
  for (let i = index - 1; i >= 0; i--) {
    if (nodes[i].depth >= depth) continue;
    depth = nodes[i].depth;
    if (/^scroll area\b/.test(stripMeta(nodes[i].text))) {
      return nodes[i].depth;
    }
  }
  return -1;
}

export function extractAnswer(nodes: ReturnType<typeof parseTree>, prompt: string) {
  const headingIdx = findPromptHeadingIndex(nodes, prompt);
  if (headingIdx === -1) return '';
  const scrollDepth = findScrollAncestorDepth(nodes, headingIdx);
  const baseDepth = nodes[headingIdx].depth;
  const lines: string[] = [];
  for (let i = headingIdx + 1; i < nodes.length; i++) {
    const node = nodes[i];
    if (scrollDepth >= 0 ? node.depth <= scrollDepth : node.depth < baseDepth) break;
    const clean = stripMeta(node.text);
    if (clean.startsWith('scroll area') && /Value:\s*Ask Gemini/i.test(node.text)) break;
    if (CONTROL_MATCHERS.input(node)) break;
    const roleMatch = clean.match(/^(menu button|table row|text entry area|standard window|split group|scroll area|outline row|toolbar|popover|button|heading|text|cell|list|container|splitter)\b/);
    const role = roleMatch?.[1] ?? '';
    if (UI_STOP_ROLES.has(role)) continue;
    if (role === 'container') {
      const containerText = node.text.trim().slice('container'.length).trim();
      if (PRIVACY_FOOTER_RE.test(containerText)) break;
      if (containerText) {
        lines.push(containerText);
        while (i + 1 < nodes.length && nodes[i + 1].depth > node.depth) i++;
      }
      continue;
    }
    const hasChildren = i + 1 < nodes.length && nodes[i + 1].depth > node.depth;
    if (role === 'cell' && hasChildren) {
      const cellText = clean.slice('cell '.length).trim();
      if (PRIVACY_FOOTER_RE.test(cellText)) break;
      continue;
    }
    const content = extractNodeContent(node.text);
    if (PRIVACY_FOOTER_RE.test(content)) break;
    if (content) lines.push(content);
  }
  return lines.join('\n').trim();
}

export function extractAccountName(nodes: ReturnType<typeof parseTree>) {
  const accountBtn = findControl(nodes, 'accountMenu');
  if (accountBtn) {
    const valMatch = accountBtn.text.match(/,\s*Value:\s*([^,]+)/);
    if (valMatch && valMatch[1].trim()) return valMatch[1].trim();
  }
  for (const node of nodes) {
    const content = extractNodeContent(node.text);
    const hiMatch = content.match(/^Hi\s+(.+?),\s+what[’']s on your mind\?/i);
    if (hiMatch && hiMatch[1].trim()) return hiMatch[1].trim();
  }
  return '';
}

function collectQuotaScanNodes(nodes: TreeNode[], prompt: string): TreeNode[] {
  if (!prompt) return nodes;
  const headingIdx = findPromptHeadingIndex(nodes, prompt);
  if (headingIdx === -1) return nodes;
  const scrollDepth = findScrollAncestorDepth(nodes, headingIdx);
  const baseDepth = nodes[headingIdx].depth;
  const scoped: TreeNode[] = [];
  for (let i = headingIdx + 1; i < nodes.length; i++) {
    const node = nodes[i];
    if (scrollDepth >= 0 ? node.depth <= scrollDepth : node.depth < baseDepth) break;
    const clean = stripMeta(node.text);
    if (clean.startsWith('scroll area') && /Value:\s*Ask Gemini/i.test(node.text)) break;
    if (CONTROL_MATCHERS.input(node)) break;
    scoped.push(node);
  }
  return scoped;
}

export function detectFailureState(nodes: ReturnType<typeof parseTree>, accountName = '', { checkQuota = true, prompt = '' }: { checkQuota?: boolean; prompt?: string } = {}) {
  const hasInput = Boolean(findControl(nodes, 'input'));
  const hasAccount = Boolean(findControl(nodes, 'accountMenu'));
  const hasSignIn = Boolean(findControl(nodes, 'signIn'));
  if (hasSignIn && !hasInput && !hasAccount) {
    return {
      code: EXIT.NOT_SIGNED_IN,
      message: 'ask-gemini: Gemini app is not signed in; sign in to Gemini in the app window.',
    };
  }
  if (!checkQuota || findControl(nodes, 'stop')) return null;

  const scanNodes = collectQuotaScanNodes(nodes, prompt);
  if (scanNodes.some((n) => RESPONSE_FEEDBACK_RE.test(stripMeta(n.text)))) {
    return null;
  }

  const account = accountName || extractAccountName(nodes) || 'unknown';
  for (const node of scanNodes) {
    const clean = stripMeta(node.text);
    if (clean.startsWith('heading ')) continue;
    const content = extractNodeContent(node.text);
    if (!content || content.length > 300) continue;
    if (QUOTA_PATTERNS.some((re) => re.test(content))) {
      return {
        code: EXIT.QUOTA_EXCEEDED,
        message: `ask-gemini: Gemini usage limit reached for account "${account}"; switch account in the Gemini app (Account and settings) and rerun.`,
      };
    }
  }
  return null;
}

export function isAnswerComplete(nodes: ReturnType<typeof parseTree>, prompt: string) {
  if (TRUNCATED_TREES.has(nodes)) return false;
  if (findControl(nodes, 'stop')) return false;
  return extractAnswer(nodes, prompt).length > 0;
}

export async function withGeminiLock<T>(
  opts: { lockDir?: string; waitMs?: number; pollMs?: number; staleMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = opts.lockDir ?? join(tmpdir(), 'luna-ask-gemini-lock');
  const waitMs = opts.waitMs ?? cfg('timeouts.gemini_lock_wait_ms');
  const pollMs = opts.pollMs ?? cfg('timeouts.gemini_poll_ms');
  const staleMs = opts.staleMs ?? cfg('timeouts.lock_stale_ms');
  const until = Date.now() + waitMs;
  while (!takeLock(lockDir, Date.now(), process.pid, staleMs)) {
    if (Date.now() >= until) {
      throw new GeminiError(
        EXIT.LOCK_BUSY,
        `ask-gemini: another ask-gemini session is using the Gemini window (lock held at ${lockPath(lockDir)}).`,
      );
    }
    await sleep(pollMs);
  }
  const owner = readLockOwner(lockDir);
  const timer = setInterval(() => refreshLock(lockDir, owner), Math.max(pollMs, Math.floor(staleMs / 3)));
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    releaseLock(lockDir, owner);
  }
}

function readLockOwner(lockDir: string): string | null {
  try {
    return lockToken(lockDir);
  } catch {
    return null;
  }
}

async function defaultOrcaRunner(args: string[], { stdin, timeoutMs = cfg('timeouts.gemini_orca_ms') }: { stdin?: string; timeoutMs?: number } = {}): Promise<unknown> {
  const cmd = process.env.ORCA_CLI_COMMAND || 'orca';
  const subcmd = args[0] === 'computer' && args[1] ? `orca computer ${args[1]}` : 'orca';
  const oneLine = (s: unknown): string => String(s || '').replace(/\s+/g, ' ').trim();
  return await new Promise<unknown>((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          try {
            resolve(JSON.parse(stdout));
          } catch (parseErr) {
            const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} returned invalid JSON: ${oneLine(msg)}`));
          }
          return;
        }
        const out = String(stdout || '').trim();
        const rawErr = String(stderr || '').trim();
        let jsonErr = '';
        for (const candidate of [out, rawErr]) {
          if (!candidate.startsWith('{')) continue;
          try {
            resolve(JSON.parse(candidate));
            return;
          } catch (parseErr) {
            jsonErr = jsonErr || (parseErr instanceof Error ? parseErr.message : String(parseErr));
          }
        }
        const errText = oneLine(rawErr);
        if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} exceeded maxBuffer (${8 * 1024 * 1024} bytes).`));
          return;
        }
        if (err.killed) {
          const sig = err.signal ? ` (${err.signal})` : '';
          const detail = errText ? `: ${errText}` : '';
          reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} timed out after ${timeoutMs}ms and was killed${sig}${detail}.`));
          return;
        }
        if (err.signal) {
          const detail = errText ? `: ${errText}` : '';
          reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} was killed by ${err.signal}${detail}.`));
          return;
        }
        if (err.code === 'ENOENT') {
          reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} executable "${cmd}" not found (ENOENT).`));
          return;
        }
        const exitInfo = err.code != null ? ` (exit ${err.code})` : '';
        const detail = errText || oneLine(jsonErr) || oneLine(out) || 'no error output';
        reject(new GeminiError(EXIT.ERROR, `ask-gemini: ${subcmd} failed${exitInfo}: ${detail}`));
      },
    );
    child.stdin?.on('error', () => {});
    if (stdin !== undefined) {
      child.stdin?.end(stdin);
    } else {
      child.stdin?.end();
    }
  });
}

function assertOk(res: unknown, context: string): JsonObject {
  const r = asRecord(res);
  if (r.ok) return asRecord(r.result);
  const err = asRecord(r.error);
  const code = err.code;
  const msg = typeof err.message === 'string' && err.message ? err.message : context;
  if (code === 'app_not_found') {
    throw new GeminiError(EXIT.APP_NOT_RUNNING, 'ask-gemini: Gemini app is not running; open Gemini and sign in first.');
  }
  if (code === 'window_not_found' || code === 'window_stale') {
    throw new GeminiError(EXIT.NO_WINDOW, 'ask-gemini: Gemini app has no open window; open a Gemini window first.');
  }
  throw new GeminiError(EXIT.ERROR, `ask-gemini: ${context} failed: ${msg}`);
}

async function ensureGeminiWindow(run: Runner): Promise<unknown> {
  const appsRes = assertOk(await run(['computer', 'list-apps', '--json']), 'list-apps');
  const apps = Array.isArray(appsRes.apps) ? appsRes.apps : [];
  if (!apps.some((a) => isRecord(a) && (a.bundleId === BUNDLE_ID || a.name === 'Gemini'))) {
    throw new GeminiError(EXIT.APP_NOT_RUNNING, 'ask-gemini: Gemini app is not running; open Gemini and sign in first.');
  }
  const winRes = assertOk(await run(['computer', 'list-windows', '--app', BUNDLE_ID, '--json']), 'list-windows');
  const windows = Array.isArray(winRes.windows) ? winRes.windows : [];
  if (windows.length === 0) {
    throw new GeminiError(EXIT.NO_WINDOW, 'ask-gemini: Gemini app has no open window; open a Gemini window first.');
  }
  return asRecord(windows[0]).id;
}

const windowArgs = (windowId: unknown): string[] => (windowId != null ? ['--window-id', String(windowId)] : []);

function findPopoverNodes(nodes: TreeNode[]): TreeNode[] {
  const result: TreeNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (!/^popover\b/.test(stripMeta(nodes[i].text))) continue;
    const baseDepth = nodes[i].depth;
    for (let j = i + 1; j < nodes.length; j++) {
      if (nodes[j].depth <= baseDepth) break;
      result.push(nodes[j]);
    }
  }
  return result;
}

function findModelOption(nodes: TreeNode[], wanted: string, pickerIndex: number, { requirePopover = false }: { requirePopover?: boolean } = {}): TreeNode | null {
  const target = wanted.toLowerCase();
  const matchesOption = (n: TreeNode) =>
    n.index !== pickerIndex &&
    /^button\b/.test(n.text) &&
    !/\bChoose model\b/i.test(stripMeta(n.text)) &&
    stripMeta(n.text).toLowerCase().includes(target);

  const popoverMatch = findPopoverNodes(nodes).find(matchesOption);
  if (popoverMatch) return popoverMatch;
  if (requirePopover) return null;
  return nodes.find(matchesOption) ?? null;
}

function isDiffSnapshot(snapshot: unknown): boolean {
  if (!snapshot) return false;
  const snap = asRecord(snapshot);
  if (snap.treeDiff) return true;
  const text = String(snap.treeText || '');
  if (parseTreeEntries(text).some((e) => !e.marker)) return false;
  return /\bNo change in the accessibility tree\b/i.test(text) || /^(?:[~+]\t*\d+\s+|-\s*\d+(?:-\d+)?$)/m.test(text);
}

function findMarkerParentPos(entries: TreeNode[], markerPos: number): number {
  const depth = entries[markerPos].depth;
  for (let i = markerPos - 1; i >= 0; i--) {
    if (!entries[i].marker && entries[i].depth < depth) return i;
  }
  return -1;
}

function spliceSubtree(entries: TreeNode[], parentPos: number, subEntries: TreeNode[]): TreeNode[] | null {
  const parentDepth = entries[parentPos].depth;
  const parentIndex = entries[parentPos].index;
  const subRootPos = subEntries.findIndex((e) => !e.marker && e.index === parentIndex);
  if (subRootPos === -1) return null;
  const baseDepth = subEntries[subRootPos].depth;
  const shifted = subEntries.slice(subRootPos).map((e) => ({
    ...e,
    depth: parentDepth + (e.depth - baseDepth),
  }));
  let end = parentPos + 1;
  while (end < entries.length && entries[end].depth > parentDepth) end++;
  return [...entries.slice(0, parentPos), ...shifted, ...entries.slice(end)];
}

function findScrollAncestorIndex(nodes: TreeNode[], index: number): number | null {
  if (index < 0 || index >= nodes.length) return null;
  let depth = nodes[index].depth;
  for (let i = index - 1; i >= 0; i--) {
    if (nodes[i].depth >= depth) continue;
    depth = nodes[i].depth;
    if (/^scroll area\b/.test(stripMeta(nodes[i].text))) {
      return nodes[i].index;
    }
  }
  return null;
}

function hasNeededControls(nodes: TreeNode[], context: string): boolean {
  if (context === 'get-app-state') {
    if (findControl(nodes, 'signIn')) return true;
    const newChat = findControl(nodes, 'newChat');
    if (!findControl(nodes, 'input') || !newChat) return false;
    return !newChat.selected || Boolean(findControl(nodes, 'modelPicker'));
  }
  if (context === 'open new chat' || context === 'select model' || context === 'verify model') {
    return Boolean(findControl(nodes, 'input') && findControl(nodes, 'modelPicker'));
  }
  if (context === 'set prompt') {
    return Boolean(findControl(nodes, 'submit'));
  }
  return false;
}

function shouldIgnoreSidebar(entries: TreeNode[], target: string, prompt: string): boolean {
  const nodes = entries.filter((e) => !e.marker);
  if (target === 'answer') return findPromptHeadingIndex(nodes, prompt) !== -1;
  return Boolean(findControl(nodes, 'input') || findControl(nodes, 'signIn'));
}

interface ExpandCandidate {
  parentPos: number;
  parentIndex: number;
  parentDepth: number;
  markerPos: number;
  scrollIdx?: number | null;
}

function findExpandableCandidates(entries: TreeNode[], expanded: Set<number>): ExpandCandidate[] {
  const candidates: ExpandCandidate[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (!entries[i].marker) continue;
    if (isInsideSidebar(entries, i)) continue;
    const parentPos = findMarkerParentPos(entries, i);
    if (parentPos === -1) continue;
    const parentIndex = entries[parentPos].index;
    if (expanded.has(parentIndex)) continue;
    candidates.push({ parentPos, parentIndex, parentDepth: entries[parentPos].depth, markerPos: i });
  }
  return candidates;
}

function pickShallowestCandidate(candidates: ExpandCandidate[]): ExpandCandidate {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].parentDepth < best.parentDepth) best = candidates[i];
  }
  return best;
}

function pickExpansionTarget(entries: TreeNode[], candidates: ExpandCandidate[], { target, prompt, needsScrollFallback, expanded }: { target: string; prompt: string; needsScrollFallback: boolean; expanded: Set<number> }): ExpandCandidate | null {
  const nodes = entries.filter((e) => !e.marker);
  const headingIdx = prompt ? findPromptHeadingIndex(nodes, prompt) : -1;
  const scrollIdx = headingIdx !== -1 ? findScrollAncestorIndex(nodes, headingIdx) : null;
  const scrollPos = scrollIdx != null ? entries.findIndex((e) => !e.marker && e.index === scrollIdx) : -1;

  if (target === 'answer' && needsScrollFallback && scrollIdx != null && scrollPos !== -1 && !expanded.has(scrollIdx)) {
    const scrollDepth = entries[scrollPos].depth;
    const shallower = candidates.filter((c) => c.parentDepth < scrollDepth);
    if (shallower.length > 0) return pickShallowestCandidate(shallower);
    return { parentPos: scrollPos, parentIndex: scrollIdx, parentDepth: scrollDepth, markerPos: -1, scrollIdx };
  }

  if (candidates.length > 0) {
    if (target === 'answer' && scrollPos !== -1) {
      const inScroll = candidates.filter((c) => c.markerPos >= scrollPos);
      if (inScroll.length > 0) return { ...pickShallowestCandidate(inScroll), scrollIdx };
    }
    return { ...pickShallowestCandidate(candidates), scrollIdx };
  }
  return null;
}

async function resolveSnapshotTree(run: Runner, windowId: unknown, initialSnapshot: unknown, { prompt = '', target = 'answer', context = 'get-app-state' }: { prompt?: string; target?: string; context?: string } = {}): Promise<{ nodes: TreeNode[]; truncated: boolean }> {
  let snapshot = initialSnapshot;
  if (isDiffSnapshot(snapshot)) {
    const fullRes = assertOk(
      await run(['computer', 'get-app-state', '--app', BUNDLE_ID, ...windowArgs(windowId), '--no-screenshot', '--json']),
      `${context} full tree`,
    );
    snapshot = fullRes.snapshot;
  }

  const snap = asRecord(snapshot);
  const truncation = asRecord(snap.truncation);
  let entries = parseTreeEntries(snap.treeText);
  const rootNode = entries.find((e) => !e.marker);
  const expanded = new Set<number>(rootNode ? [rootNode.index] : []);
  const sawAnyMarkers = entries.some((e) => e.marker);
  const maxDepthFlag = Boolean(truncation.maxDepthReached);
  let needsScrollFallback = target === 'answer' && (maxDepthFlag || (Boolean(truncation.truncated) && !sawAnyMarkers));
  let subtreeTruncated = false;

  for (let step = 0; step < MAX_SUBTREE_EXPANSIONS; step++) {
    const nodes = entries.filter((e) => !e.marker);
    if (target === 'controls' && hasNeededControls(nodes, context)) break;
    const candidates = findExpandableCandidates(entries, expanded);
    const chosen = pickExpansionTarget(entries, candidates, { target, prompt, needsScrollFallback, expanded });
    if (!chosen) break;

    expanded.add(chosen.parentIndex);
    const subRes = assertOk(
      await run([
        'computer', 'get-app-state', '--app', BUNDLE_ID, ...windowArgs(windowId),
        '--element-index', String(chosen.parentIndex), '--no-screenshot', '--json',
      ]),
      `${context} subtree`,
    );
    const subSnap = asRecord(subRes.snapshot);
    const subTruncation = asRecord(subSnap.truncation);
    const subEntries = parseTreeEntries(subSnap.treeText);
    const nextEntries = spliceSubtree(entries, chosen.parentPos, subEntries);
    if (!nextEntries) {
      subtreeTruncated = true;
      break;
    }
    entries = nextEntries;
    if (subTruncation.truncated || subTruncation.maxDepthReached) {
      if (findExpandableCandidates(subEntries, expanded).length === 0) {
        subtreeTruncated = true;
      } else if (chosen.markerPos === -1 || chosen.parentIndex === chosen.scrollIdx) {
        needsScrollFallback = false;
      }
    } else if (chosen.markerPos === -1 || chosen.parentIndex === chosen.scrollIdx) {
      needsScrollFallback = false;
    }
  }

  const nodes = entries.filter((e) => !e.marker);
  const ignoreSidebar = shouldIgnoreSidebar(entries, target, prompt);
  const remainingNonSidebarMarkers = entries.some((e, i) => e.marker && !(ignoreSidebar && isInsideSidebar(entries, i)));
  const truncated = remainingNonSidebarMarkers || subtreeTruncated || needsScrollFallback;
  if (truncated) TRUNCATED_TREES.add(nodes);
  return { nodes, truncated };
}

async function selectModel(run: Runner, windowId: unknown, modelKey: string, initialNodes: TreeNode[], { explicitModel = false }: { explicitModel?: boolean } = {}): Promise<TreeNode[]> {
  const wanted = MODEL_LABELS[modelKey];
  let nodes = initialNodes;
  let picker = findControl(nodes, 'modelPicker');
  if (!picker) {
    if (explicitModel) {
      throw new GeminiError(EXIT.MODEL_UNAVAILABLE, `ask-gemini: model picker not found in window; cannot select model "${wanted}".`);
    }
    return nodes;
  }
  if (stripMeta(picker.text).toLowerCase().includes(wanted.toLowerCase())) return nodes;

  let option = findModelOption(nodes, wanted, picker.index, { requirePopover: true });
  if (!option) {
    const openRes = assertOk(
      await run(['computer', 'click', '--app', BUNDLE_ID, ...windowArgs(windowId), '--element-index', String(picker.index), '--no-screenshot', '--full-tree', '--json']),
      'open model picker',
    );
    ({ nodes } = await resolveSnapshotTree(run, windowId, openRes?.snapshot, { target: 'controls', context: 'open model picker' }));
    option = findModelOption(nodes, wanted, picker.index);
  }
  if (!option) {
    throw new GeminiError(EXIT.MODEL_UNAVAILABLE, `ask-gemini: model "${wanted}" option not found in model picker.`);
  }
  if (option.disabled) {
    throw new GeminiError(
      EXIT.MODEL_UNAVAILABLE,
      `ask-gemini: model "${wanted}" is unavailable or locked on this account (current: "${stripMeta(picker.text)}").`,
    );
  }
  const pickRes = assertOk(
    await run(['computer', 'click', '--app', BUNDLE_ID, ...windowArgs(windowId), '--element-index', String(option.index), '--no-screenshot', '--full-tree', '--json']),
    'select model',
  );
  ({ nodes } = await resolveSnapshotTree(run, windowId, pickRes?.snapshot, { target: 'controls', context: 'select model' }));
  picker = findControl(nodes, 'modelPicker');
  if (!picker) {
    const stateRes = assertOk(
      await run(['computer', 'get-app-state', '--app', BUNDLE_ID, ...windowArgs(windowId), '--no-screenshot', '--json']),
      'verify model',
    );
    ({ nodes } = await resolveSnapshotTree(run, windowId, stateRes?.snapshot, { target: 'controls', context: 'verify model' }));
    picker = findControl(nodes, 'modelPicker');
  }
  const current = picker ? stripMeta(picker.text) : 'unknown';
  if (!current.toLowerCase().includes(wanted.toLowerCase())) {
    throw new GeminiError(
      EXIT.MODEL_UNAVAILABLE,
      `ask-gemini: model "${wanted}" is unavailable or locked on this account (current: "${current}").`,
    );
  }
  return nodes;
}

function requireInput(nodes: TreeNode[], accountName: string): TreeNode {
  const input = findControl(nodes, 'input');
  if (input) return input;
  const fail = detectFailureState(nodes, accountName);
  if (fail) throw new GeminiError(fail.code, fail.message);
  throw new GeminiError(EXIT.ERROR, 'ask-gemini: Ask Gemini input field not found in window.');
}

interface AskGeminiOptions {
  prompt?: string;
  model?: string | null;
  runner?: Runner;
  timeoutMs?: number;
  pollMs?: number;
  stablePolls?: number;
  orcaTimeoutMs?: number;
}

async function runAskGemini(opts: AskGeminiOptions): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const prompt = String(opts.prompt ?? '');
  const run: Runner = opts.runner ?? ((args, runOpts) => defaultOrcaRunner(args, { ...runOpts, timeoutMs: opts.orcaTimeoutMs ?? cfg('timeouts.gemini_orca_ms') }));
  const timeoutMs = opts.timeoutMs ?? cfg('timeouts.gemini_ms');
  const pollMs = opts.pollMs ?? cfg('timeouts.gemini_poll_ms');
  const stablePolls = opts.stablePolls ?? cfg('timeouts.gemini_stable_polls_count');
  const explicitModel = opts.model !== undefined && opts.model !== null;
  const modelKey = (explicitModel ? String(opts.model) : 'neon').trim().toLowerCase();
  if (!MODEL_LABELS[modelKey]) {
    throw new GeminiError(EXIT.USAGE, `ask-gemini: unsupported model "${opts.model}"; use neon or hydrogen.`);
  }

  const windowId = await ensureGeminiWindow(run);
  const initialRes = assertOk(
    await run(['computer', 'get-app-state', '--app', BUNDLE_ID, ...windowArgs(windowId), '--no-screenshot', '--json']),
    'get-app-state',
  );
  let { nodes } = await resolveSnapshotTree(run, windowId, initialRes.snapshot, { target: 'controls', context: 'get-app-state' });
  let accountName = extractAccountName(nodes);
  const initialFail = detectFailureState(nodes, accountName, { checkQuota: false });
  if (initialFail) throw new GeminiError(initialFail.code, initialFail.message);

  const newChat = findControl(nodes, 'newChat');
  if (newChat && !newChat.selected) {
    const chatRes = assertOk(
      await run(['computer', 'click', '--app', BUNDLE_ID, ...windowArgs(windowId), '--element-index', String(newChat.index), '--no-screenshot', '--full-tree', '--json']),
      'open new chat',
    );
    ({ nodes } = await resolveSnapshotTree(run, windowId, chatRes.snapshot, { target: 'controls', context: 'open new chat' }));
    accountName = accountName || extractAccountName(nodes);
  }

  requireInput(nodes, accountName);
  nodes = await selectModel(run, windowId, modelKey, nodes, { explicitModel });
  const input = requireInput(nodes, accountName);

  const setRes = assertOk(
    await run(
      [
        'computer', 'set-value', '--app', BUNDLE_ID, ...windowArgs(windowId),
        '--element-index', String(input.index), '--value-stdin', '--no-screenshot', '--full-tree', '--json',
      ],
      { stdin: prompt },
    ),
    'set prompt',
  );
  ({ nodes } = await resolveSnapshotTree(run, windowId, setRes.snapshot, { target: 'controls', context: 'set prompt' }));

  const submit = findControl(nodes, 'submit');
  if (!submit) {
    throw new GeminiError(EXIT.ERROR, 'ask-gemini: Submit button did not appear after setting prompt.');
  }
  const submitRes = assertOk(
    await run(['computer', 'click', '--app', BUNDLE_ID, ...windowArgs(windowId), '--element-index', String(submit.index), '--no-screenshot', '--full-tree', '--json']),
    'submit prompt',
  );
  let treeTruncated = false;
  ({ nodes, truncated: treeTruncated } = await resolveSnapshotTree(
    run,
    windowId,
    submitRes.snapshot,
    { prompt, target: 'answer', context: 'submit prompt' },
  ));

  const deadline = Date.now() + timeoutMs;
  let lastAnswer = '';
  let stableCount = 0;

  while (true) {
    const fail = detectFailureState(nodes, accountName, { prompt });
    if (fail) throw new GeminiError(fail.code, fail.message);

    const hasStop = Boolean(findControl(nodes, 'stop'));
    if (!hasStop && treeTruncated && extractAnswer(nodes, prompt).length > 0) {
      throw new GeminiError(
        EXIT.ERROR,
        'ask-gemini: Gemini accessibility snapshot was truncated (snapshot limit); unable to read the complete answer.',
      );
    }

    if (!hasStop && !treeTruncated && isAnswerComplete(nodes, prompt)) {
      const answer = extractAnswer(nodes, prompt);
      if (answer === lastAnswer) {
        stableCount++;
      } else {
        lastAnswer = answer;
        stableCount = 1;
      }
      if (stableCount >= stablePolls) {
        return { exitCode: EXIT.OK, stdout: answer, stderr: '' };
      }
    } else {
      lastAnswer = '';
      stableCount = 0;
    }

    if (Date.now() >= deadline) {
      if (treeTruncated && !hasStop) {
        throw new GeminiError(
          EXIT.ERROR,
          'ask-gemini: Gemini accessibility snapshot remained truncated (snapshot limit); unable to read the complete answer.',
        );
      }
      throw new GeminiError(EXIT.TIMED_OUT, `ask-gemini: timed out after ${timeoutMs}ms waiting for Gemini response.`);
    }
    await sleep(pollMs);

    const pollRes = assertOk(
      await run(['computer', 'get-app-state', '--app', BUNDLE_ID, ...windowArgs(windowId), '--no-screenshot', '--json']),
      'poll response',
    );
    ({ nodes, truncated: treeTruncated } = await resolveSnapshotTree(
      run,
      windowId,
      pollRes.snapshot,
      { prompt, target: 'answer', context: 'poll response' },
    ));
  }
}

export async function askGemini(opts: AskGeminiOptions & { noLock?: boolean; lockDir?: string; lockWaitMs?: number }) {
  if (!String(opts?.prompt || '').trim()) {
    return { exitCode: EXIT.USAGE, stdout: '', stderr: 'ask-gemini: missing prompt; pass as argument or stdin.' };
  }
  try {
    const exec = () => runAskGemini(opts);
    return opts.noLock ? await exec() : await withGeminiLock({ lockDir: opts.lockDir, waitMs: opts.lockWaitMs }, exec);
  } catch (err) {
    if (err instanceof GeminiError) {
      return { exitCode: err.exitCode, stdout: '', stderr: err.message };
    }
    return { exitCode: EXIT.ERROR, stdout: '', stderr: `ask-gemini: ${isRecord(err) && typeof err.message === 'string' ? err.message : String(err)}` };
  }
}

function parseCliArgs(argv: string[]) {
  let model: string | undefined;
  let rawTimeout: string | undefined;
  let noLock = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--help' || arg === '-h') return { help: true, model, timeoutMs: undefined, noLock, prompt: '' };
    if (arg === '--no-lock') { noLock = true; continue; }
    if (arg === '--model') {
      if (i + 1 >= argv.length) throw new GeminiError(EXIT.USAGE, 'ask-gemini: --model requires a value.');
      model = argv[++i];
      continue;
    }
    if (arg.startsWith('--model=')) { model = arg.slice('--model='.length); continue; }
    if (arg === '--timeout') {
      if (i + 1 >= argv.length) throw new GeminiError(EXIT.USAGE, 'ask-gemini: --timeout requires a value.');
      rawTimeout = argv[++i];
      continue;
    }
    if (arg.startsWith('--timeout=')) { rawTimeout = arg.slice('--timeout='.length); continue; }
    if (arg.startsWith('-')) throw new GeminiError(EXIT.USAGE, `ask-gemini: unknown option ${arg}`);
    positional.push(arg);
  }
  let timeoutMs;
  if (rawTimeout !== undefined) {
    timeoutMs = Number(rawTimeout);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new GeminiError(EXIT.USAGE, `ask-gemini: invalid --timeout "${rawTimeout}"; expected positive milliseconds.`);
    }
  }
  return { help: false, model, timeoutMs, noLock, prompt: positional.join(' ') };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${errorMessage(err)}\n`);
    process.exit(EXIT.USAGE);
  }
  if (parsed.help) {
    process.stdout.write('Usage: ask-gemini [--model neon|hydrogen] [--timeout <ms>] [--no-lock] [--] [<prompt>]\n');
    process.exit(EXIT.OK);
  }
  const prompt = (parsed.prompt || (await readStdin())).trim();
  if (!prompt) {
    process.stderr.write('ask-gemini: missing prompt; pass as argument or stdin.\n');
    process.exit(EXIT.USAGE);
  }
  const res = await askGemini({
    prompt,
    model: parsed.model,
    timeoutMs: parsed.timeoutMs,
    noLock: parsed.noLock,
  });
  if (res.stdout) process.stdout.write(`${res.stdout}\n`);
  if (res.stderr) process.stderr.write(`${res.stderr}\n`);
  process.exit(res.exitCode);
}

const entry = process.argv[1];
const isEntry = typeof entry === 'string' && realpathSync(entry) === fileURLToPath(import.meta.url);
if (isEntry) {
  await main();
}
