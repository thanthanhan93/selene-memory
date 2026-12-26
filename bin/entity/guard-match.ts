// Guard match prefilter: the one owner of the `match-*` field names and prefilter semantics.
import { relative, matchesGlob } from 'node:path';
import { MATCH_KEYS } from './guard.ts';

type GuardFrontmatter = Record<string, unknown>;
interface GuardEvent { tool_name?: unknown; tool_input?: Record<string, unknown>; cwd?: unknown; prompt?: unknown }

const vals = (fm: GuardFrontmatter | null | undefined, k: string): string[] => ([] as unknown[]).concat(fm?.[k] ?? []).filter(v => typeof v === 'string' && v !== '') as string[];
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const input = (event: GuardEvent): Record<string, unknown> => (event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {});

const pathOf = (event: GuardEvent): string | undefined => {
  const i = input(event);
  return [i.file_path, i.path, i.notebook_path].find(v => typeof v === 'string') as string | undefined;
};
const texts = (event: GuardEvent): string[] => {
  const i = input(event);
  const edits = Array.isArray(i.edits) ? i.edits.map((e: Record<string, unknown> | null | undefined) => e?.new_string) : [];
  return [i.content, i.new_string, ...edits, event.prompt].filter(v => typeof v === 'string') as string[];
};

const test: Record<string, (event: GuardEvent, vs: string[]) => boolean> = {
  'match-tool': (event, vs) => typeof event.tool_name === 'string' && vs.includes(event.tool_name),
  'match-path': (event, vs) => {
    const p = pathOf(event);
    if (p === undefined) return false;
    const forms = [p];
    if (typeof event.cwd === 'string') forms.push(relative(event.cwd, p));
    return vs.some(g => forms.some(f => matchesGlob(f, g)));
  },
  'match-command': (event, vs) => {
    const c = str(input(event).command);
    return c !== undefined && vs.some(r => new RegExp(r).test(c));
  },
  'match-content': (event, vs) => {
    const ts = texts(event);
    return vs.some(r => { const re = new RegExp(r); return ts.some(t => re.test(t)); });
  },
};

export const hasMatch = (fm: GuardFrontmatter | null | undefined) => MATCH_KEYS.some(k => vals(fm, k).length > 0);

export function matchGuard(fm: GuardFrontmatter | null | undefined, event: unknown) {
  if (!event || typeof event !== 'object') return false;
  return MATCH_KEYS.every(k => {
    const vs = vals(fm, k);
    if (!vs.length) return true;
    try { return test[k](event as GuardEvent, vs); } catch { return false; }
  });
}

export const matchError = (fm: GuardFrontmatter | null | undefined) => {
  const unknown = Object.keys(fm ?? {}).find(k => k.startsWith('match') && !MATCH_KEYS.includes(k));
  if (unknown) return `unknown-match-key:${unknown}`;
  for (const k of ['match-command', 'match-content']) {
    for (const v of vals(fm, k)) {
      try { new RegExp(v); } catch { return `bad-regex:${k}`; }
    }
  }
  return '';
};
