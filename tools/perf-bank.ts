// Tool: Benchmark Bank sidebar redraw and worker file handlers on a synthetic one-year bank. Run: node tools/perf-bank.ts. Used by: owner.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const root = mkdtempSync(join(tmpdir(), 'perf-bank-'));
const ws = mkdtempSync(join(tmpdir(), 'perf-ws-'));
process.env.MEMORY_BANK = root;

function put(rel: string, text: string) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function seedYearBank() {
  const groups = ['alpha', 'beta', 'gamma', 'delta'];
  for (const g of groups) {
    put(`groups/${g}/group.json`, JSON.stringify({ repos: [`/x/${g}-api`, `/x/${g}-web`], bots: [] }));
    put(`groups/${g}/guide.md`, `# Guide for ${g}\n\nKeep code simple.\n`);
    for (let i = 0; i < 10; i++) {
      put(`groups/${g}/howto/howto-${i}.md`, `# Howto ${i}\n\nSteps for ${g} task ${i}.\n`);
    }
    for (const r of [`${g}-api`, `${g}-web`]) {
      for (let i = 0; i < 32; i++) {
        put(`knowledge/${r}/note-${i}.md`, `---\ntitle: Note ${i} for ${r}\nsummary: Synthetic note ${i}\n---\n\nDetails for ${r} note ${i}.\n`);
      }
    }
  }
  for (let i = 0; i < 61; i++) {
    put(`knowledge/global/shared-${i}.md`, `---\ntitle: Shared ${i}\nsummary: Shared rule ${i}\n---\n\nShared body ${i}.\n`);
  }
}

function median(nums: number[]) {
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

type JsonObject = Record<string, unknown>;
const isRecord = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

interface FileEntry { path: string; [key: string]: unknown }
interface FilesResult { files: FileEntry[] }
interface UiBank {
  ready: Promise<unknown>;
  setFiles(files: FileEntry[]): void;
  sidebarHtml(): string;
}
interface PerfWindow {
  orca: { plugin: { request: () => Promise<unknown>; on(): void }; storage: { get: () => Promise<unknown>; set: () => Promise<void>; onDidChange(): void } };
  setTimeout: () => number;
  clearTimeout: () => void;
  Bank?: UiBank;
}

try {
  seedYearBank();
  const { default: activate, deactivate } = await import('../plugin/worker.ts');
  const handlers: Record<string, (arg: JsonObject) => Promise<unknown>> = {};
  const posts: Array<{ e: unknown; p: unknown }> = [];
  const orca = {
    panels: { handle: (n: string, fn: (arg: JsonObject) => Promise<unknown>) => { handlers[n] = fn; }, post: (e: unknown, p: unknown) => posts.push({ e, p }) },
    commands: { register() {} },
    host: {
      call: async (method: string) => {
        if (method === 'workspace.readContext') return { workspaceId: 'w1' };
        if (method === 'workspace.list') return { workspaces: [{ id: 'w1', path: ws, hostId: 'local' }] };
        return { opened: true };
      },
    },
    log() {},
  };
  activate(orca);

  const filesResRaw = await handlers.files({});
  const files: FileEntry[] = [];
  if (isRecord(filesResRaw) && Array.isArray(filesResRaw.files)) {
    for (const f of filesResRaw.files) if (isRecord(f) && typeof f.path === 'string') files.push({ ...f, path: f.path });
  }
  const tFiles: number[] = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.files({});
    tFiles.push(performance.now() - s);
  }
  const tFile: number[] = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.file({ path: files[i % files.length].path });
    tFile.push(performance.now() - s);
  }
  const tOpen: number[] = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.openFile({ path: files[i % files.length].path });
    tOpen.push(performance.now() - s);
  }

  const els = new Map<string, JsonObject>();
  const el = (id: string): JsonObject | undefined => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, scrollTop: 0, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id);
  };
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {}, toggleAttribute() {} },
    querySelector: (s: string) => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const filesRes = { files };
  const win: PerfWindow = { orca: { plugin: { request: async () => filesRes, on() {} }, storage: { get: async () => null, set: async () => {}, onDidChange() {} } }, setTimeout: () => 0, clearTimeout() {} };
  const ctx = vm.createContext({ window: win, document, setTimeout: win.setTimeout, clearTimeout: win.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`../plugin/ui/${name}`, import.meta.url), 'utf8'), ctx, { filename: name });
  }
  const B = win.Bank;
  if (!B) throw new Error('sidebar ui did not define Bank');
  await B.ready;
  B.setFiles(files);
  const tRedraw: number[] = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    B.sidebarHtml();
    tRedraw.push(performance.now() - s);
  }

  deactivate();
  const report = {
    note: 'redrawMs measures building the HTML string only, not browser layout or paint.',
    fileCount: files.length,
    redrawMs: { median: +median(tRedraw).toFixed(2), max: +Math.max(...tRedraw).toFixed(2) },
    filesHandlerMs: { median: +median(tFiles).toFixed(2), max: +Math.max(...tFiles).toFixed(2) },
    fileHandlerMs: { median: +median(tFile).toFixed(2), max: +Math.max(...tFile).toFixed(2) },
    openFileHandlerMs: { median: +median(tOpen).toFixed(2), max: +Math.max(...tOpen).toFixed(2) },
  };
  console.log(JSON.stringify(report, null, 2));
  if (report.redrawMs.max > 16) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
}
