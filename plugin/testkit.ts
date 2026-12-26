import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmp } from '../bin/testkit.ts';

export const bank = tmp('plugin-bank-');
process.env.MEMORY_BANK = bank;
process.env.BANK_PLUGIN_POLL_MS = '20';

export function put(rel: string, text: string) {
  const file = join(bank, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export function resetBank() {
  for (const d of ['work', 'groups', 'knowledge', '.cache']) rmSync(join(bank, d), { recursive: true, force: true });
}

interface TicketTextInput {
  key: string;
  title?: string;
  status?: string;
  kind?: string;
  waitsOn?: string;
  parent?: string;
  intent?: string;
  body?: string;
  color?: string;
  touched?: string;
  assignee?: string;
  comments?: string[];
}

export const ticketText = ({ key, title = `Title of ${key}`, status = 'ready', kind = 'feat', waitsOn = '', parent = '', intent = 'Do the thing', body = '', color = '', touched = '', assignee = '', comments = [] }: TicketTextInput) => [
  '---', `key: ${key}`, 'created: 2026-01-02', `kind: ${kind}`, `status: ${status}`, ...(waitsOn ? [`waits-on: ${waitsOn}`] : []),
  ...(color ? [`color: ${color}`] : []), ...(touched ? [`touched: ${touched}`] : []), ...(assignee ? [`assignee: ${assignee}`] : []), '---',
  `# ${title}`, `Intent: ${intent}`, ...(parent ? [`Parent: ${parent}`] : []),
  'Todo:', '- [ ] first step', '- [x] second step', '## Notes', body, '## Comments', ...comments, '',
].join('\n');

export const putTicket = (project: string, id: string, t: Partial<TicketTextInput> = {}) => put(`work/${project}/backlog/${id}.md`, ticketText({ key: id.toUpperCase(), ...t }));

export const putDone = (project: string, id: string, date: string, pr: number, { parent = '', title = `Finished ${id}` }: { parent?: string; title?: string } = {}) => put(`work/${project}/backlog/done/${id}-${date}.md`,
  `---\nkey: ${id.toUpperCase()}\nkind: fix\nstatus: done\n---\n# ${title}\nIntent: x\n${parent ? `Parent: ${parent}\n` : ''}\nDone: PR ${pr} merged ${date}, branch ${id}\n`);

export const putSync = (entries: unknown) => put('.cache/backlog-sync.json', JSON.stringify(entries));

export const putGroup = (name: string, repos: string[]) => put(`groups/${name}/group.json`, JSON.stringify({ repos, bots: [] }));

export function fakeOrca({ workspaces = [], context = null }: { workspaces?: object[]; context?: object | null } = {}) {
  const handlers: Record<string, (input?: any) => Promise<any>> = {};
  const commands: Record<string, (...args: any[]) => any> = {};
  const calls: { method: string; params?: any }[] = [];
  const posts: { event: string; payload: unknown }[] = [];
  const waiters: { method: string; count: number; resolve: () => void }[] = [];
  const logs: string[] = [];
  const settle = () => { for (const w of [...waiters]) if (calls.filter(c => c.method === w.method).length >= w.count) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); } };
  const answers: Record<string, (params?: any) => any> = { 'workspace.readContext': () => context, 'workspace.list': () => ({ workspaces }), 'editor.open': () => ({ opened: true }), 'statusBar.update': () => ({ ok: true }) };
  const orca = {
    panels: {
      handle: (name: string, fn: (input: any) => Promise<any>) => { handlers[name] = fn; },
      post: (event: string, payload: unknown) => { posts.push({ event, payload }); },
    },
    commands: { register: (id: string, fn: (...args: any[]) => any) => { commands[id] = fn; } },
    host: { call: async (method: string, params?: any) => { calls.push({ method, params }); settle(); return answers[method]?.(params); } },
    log: (m: string) => logs.push(m),
  };
  const waitFor = (method: string, count = 1) => new Promise<void>(resolve => { waiters.push({ method, count, resolve }); settle(); });
  return { orca, handlers, commands, calls, posts, logs, waitFor, callsOf: (method: string) => calls.filter(c => c.method === method) };
}
