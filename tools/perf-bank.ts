// Tool: Benchmark Bank sidebar redraw and worker file handlers on a synthetic one-year bank. Run: node tools/perf-bank.ts. Used by: owner.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

const root = mkdtempSync(join(tmpdir(), 'perf-bank-'));
const ws = mkdtempSync(join(tmpdir(), 'perf-ws-'));
process.env.MEMORY_BANK = root;

function put(rel, text) {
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

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

try {
  seedYearBank();
  const { default: activate, deactivate } = await import('../plugin/worker.mjs');
  const handlers: Record<string, any> = {};
  const posts = [];
  const orca = {
    panels: { handle: (n, fn) => { handlers[n] = fn; }, post: (e, p) => posts.push({ e, p }) },
    commands: { register() {} },
    host: {
      call: async method => {
        if (method === 'workspace.readContext') return { workspaceId: 'w1' };
        if (method === 'workspace.list') return { workspaces: [{ id: 'w1', path: ws, hostId: 'local' }] };
        return { opened: true };
      },
    },
    log() {},
  };
  activate(orca);

  const filesRes = await handlers.files({});
  const tFiles = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.files({});
    tFiles.push(performance.now() - s);
  }
  const tFile = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.file({ path: filesRes.files[i % filesRes.files.length].path });
    tFile.push(performance.now() - s);
  }
  const tOpen = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    await handlers.openFile({ path: filesRes.files[i % filesRes.files.length].path });
    tOpen.push(performance.now() - s);
  }

  const els = new Map();
  const el = id => {
    if (!els.has(id)) els.set(id, { id, innerHTML: '', value: '', textContent: '', hidden: false, scrollTop: 0, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => null });
    return els.get(id);
  };
  const document = {
    title: '',
    activeElement: null,
    documentElement: { dataset: {}, toggleAttribute() {} },
    querySelector: s => (s.startsWith('#') ? el(s) : null),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const win = { orca: { plugin: { request: async () => filesRes, on() {} }, storage: { get: async () => null, set: async () => {}, onDidChange() {} } }, setTimeout: () => 0, clearTimeout() {} };
  const ctx = vm.createContext({ window: win, document, setTimeout: win.setTimeout, clearTimeout: win.clearTimeout });
  for (const name of ['base.js', 'state.js', 'theme.js', 'sidebar.js']) {
    vm.runInContext(readFileSync(new URL(`../plugin/ui/${name}`, import.meta.url), 'utf8'), ctx, { filename: name });
  }
  const B = (win as any).Bank;
  await B.ready;
  B.setFiles(filesRes.files);
  const tRedraw = [];
  for (let i = 0; i < 15; i++) {
    const s = performance.now();
    B.sidebarHtml();
    tRedraw.push(performance.now() - s);
  }

  deactivate();
  const report = {
    note: 'redrawMs measures building the HTML string only, not browser layout or paint.',
    fileCount: filesRes.files.length,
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
